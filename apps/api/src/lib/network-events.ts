import { createHash } from 'node:crypto';

import { PutObjectCommand } from '@aws-sdk/client-s3';
import { z } from 'zod';

import { env } from '../env';
import type { Prisma } from '../generated/prisma/client';
import { log, reason } from './log';
import { endpointKey, type NetworkOwner, type NetworkOwners } from './network-owners';
import { prisma } from './prisma';
import { s3 } from './s3';
import { sandboxChild } from './sandbox-children';
import { runnerNetworkFile } from './sandbox-control';

/**
 * O que o gateway da rede (apps/qemu-runner/gateway) registrou nos modos "fake" e "internet": cada
 * consulta DNS, pedido HTTP (com o TLS aberto), e-mail, FTP, conexao crua e tentativa barrada. O
 * runner guarda um events.jsonl por VM, que so cresce; a API le dele o que ainda nao leu, a cada
 * coleta, e a ultima parte antes de destruir a VM. O texto vem da amostra: nunca HTML.
 */

export const NETWORK_KINDS = [
  'http',
  'dns',
  'tls',
  'mail',
  'ftp',
  'raw',
  'ping',
  'blocked',
  'limit',
] as const;
export type NetworkKind = (typeof NETWORK_KINDS)[number];

const rawBody = z.object({
  size: z.number(),
  sha256: z.string().optional(),
  preview: z.string().optional(),
  saved: z.boolean().optional(),
});
const rawEvent = z
  .object({
    seq: z.number().int(),
    time: z.string(),
    kind: z.enum(NETWORK_KINDS),
    proto: z.string().optional(),
    dst: z.string().optional(),
    dstPort: z.number().int().optional(),
    host: z.string().optional(),
    tls: z.boolean().optional(),
    simulated: z.boolean().optional(),
    request: rawBody.optional(),
    response: rawBody.optional(),
  })
  .loose();

/** Um corpo transferido, como a tela o mostra: o comeco em texto ou, se binario, em hexadecimal. */
export interface NetworkBody {
  size: number;
  sha256?: string;
  saved?: boolean;
  text?: string;
  hex?: string;
}

/** O que cada tipo de evento traz (gateway/record.go). */
export interface NetworkData {
  srcPort?: number;
  qtype?: string;
  answers?: string[];
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  status?: number;
  respType?: string;
  request?: NetworkBody;
  response?: NetworkBody;
  version?: string;
  alpn?: string;
  cert?: { subject: string; issuer: string; notAfter: string; sha256: string; problem?: string };
  user?: string;
  password?: string;
  from?: string;
  to?: string[];
  path?: string;
  error?: string;
}

export interface NetworkEvent {
  seq: number;
  time: Date;
  kind: string;
  proto: string | null;
  dst: string | null;
  dstPort: number | null;
  host: string | null;
  tls: boolean;
  simulated: boolean;
  data: NetworkData;
}

const HEX_BYTES = 256;

export function describeBody(body: z.infer<typeof rawBody>): NetworkBody {
  const out: NetworkBody = { size: body.size, sha256: body.sha256, saved: body.saved };
  const bytes = Buffer.from(body.preview ?? '', 'base64');
  if (!bytes.length) return out;
  const text = bytes.toString('utf8');
  // Um corte no meio de um caractere deixa um � no fim; mais que alguns, e binario.
  const odd = text.match(/[^\P{Cc}\t\r\n]|\ufffd/gu)?.length ?? 0;
  if (odd <= Math.max(1, text.length / 100) && !text.includes('\0')) return { ...out, text };
  return { ...out, hex: bytes.subarray(0, HEX_BYTES).toString('hex') };
}

/** As linhas inteiras de um pedaco do events.jsonl, e quantos bytes elas ocupam. */
export function parseNetworkEvents(chunk: Buffer): { events: NetworkEvent[]; bytes: number } {
  const end = chunk.lastIndexOf(0x0a) + 1;
  const events: NetworkEvent[] = [];
  for (const line of chunk.subarray(0, end).toString('utf8').split('\n')) {
    if (!line) continue;
    let json: unknown;
    try {
      // O Postgres nao guarda o caractere nulo em JSON.
      json = JSON.parse(line, (_key, value: unknown) =>
        typeof value === 'string' ? value.replaceAll('\0', '') : value,
      );
    } catch {
      continue;
    }
    const parsed = rawEvent.safeParse(json);
    if (!parsed.success) continue;
    const {
      seq,
      time,
      kind,
      proto,
      dst,
      dstPort,
      host,
      tls,
      simulated,
      request,
      response,
      ...rest
    } = parsed.data;
    events.push({
      seq,
      time: new Date(time),
      kind,
      proto: proto ?? null,
      dst: dst ?? null,
      dstPort: dstPort ?? null,
      host: host ?? null,
      tls: tls ?? false,
      simulated: simulated ?? false,
      data: {
        ...(rest as NetworkData),
        ...(request && { request: describeBody(request) }),
        ...(response && { response: describeBody(response) }),
      },
    });
  }
  return { events, bytes: end };
}

const collecting = new Map<string, Promise<number>>();

/** Le o que o gateway registrou desde a ultima vez. Duas chamadas juntas fazem uma leitura so. */
export function collectNetwork(sessionId: string): Promise<number> {
  const current = collecting.get(sessionId);
  if (current) return current;
  const run = collect(sessionId).finally(() => collecting.delete(sessionId));
  collecting.set(sessionId, run);
  return run;
}

async function collect(sessionId: string): Promise<number> {
  const session = await prisma.sandboxSession.findUnique({
    where: { id: sessionId },
    select: {
      vmid: true,
      network: true,
      networkOffset: true,
      entry: { select: { id: true, title: true, ownerId: true, sha256: true } },
    },
  });
  if (!session?.vmid || session.network === 'isolated') return 0;
  const vmid = session.vmid;
  const chunk = await runnerNetworkFile(vmid, 'events', session.networkOffset);
  if (!chunk?.length) return 0;
  const { events, bytes } = parseNetworkEvents(chunk);
  if (!bytes) return 0;
  await prisma.$transaction([
    prisma.sandboxNetworkEvent.createMany({
      data: events.map((e) => ({
        ...e,
        sessionId,
        data: e.data as unknown as Prisma.InputJsonValue,
      })),
      skipDuplicates: true,
    }),
    prisma.sandboxSession.update({
      where: { id: sessionId },
      data: { networkOffset: session.networkOffset + bytes },
    }),
  ]);
  for (const e of events) {
    if (e.data.response?.saved && e.data.response.sha256) {
      await importDownload(sessionId, vmid, session.entry, e).catch((err: unknown) =>
        log.warn(`[rede] download do ambiente ${sessionId} não importado: ${reason(err)}`),
      );
    }
  }
  return events.length;
}

/** O arquivo que a amostra baixou vira amostra filha, como os que ela gravou. */
async function importDownload(
  sessionId: string,
  vmid: number,
  sample: { id: string; title: string; ownerId: string; sha256: string | null },
  e: NetworkEvent,
): Promise<void> {
  const url = e.data.url ?? '';
  const sha256 = e.data.response!.sha256!;
  const size = e.data.response!.size;
  if (sha256 === sample.sha256 || size > env.SANDBOX_DROPPED_MAX_MB * 1024 * 1024) return;
  const known = await prisma.sandboxDroppedFile.findMany({
    where: { sessionId, image: null },
    select: { sha256: true },
  });
  if (known.some((k) => k.sha256 === sha256)) return;
  if (known.length >= env.SANDBOX_DROPPED_MAX_FILES) return;
  let name = '';
  try {
    name = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
  } catch {
    /* endereco fora do padrao: fica o nome generico */
  }
  name = name.replace(/[^\w.\- ]+/g, '_').slice(-120) || 'download.bin';
  const childEntryId = await sandboxChild(
    sample,
    {
      sha256,
      name,
      title: `${name} (baixado no sandbox)`,
      description: `Arquivo baixado de ${url.slice(0, 500)} pela execução de "${sample.title}" no sandbox.`,
    },
    async () => {
      const data = await runnerNetworkFile(vmid, sha256);
      if (!data || createHash('sha256').update(data).digest('hex') !== sha256) {
        throw new Error('o arquivo baixado não chegou inteiro do runner');
      }
      return data;
    },
  );
  const row = { size, sha256, childEntryId };
  await prisma.sandboxDroppedFile.upsert({
    where: { sessionId_path: { sessionId, path: url } },
    create: { sessionId, path: url, ...row },
    update: row,
  });
}

/** Antes de destruir a VM: o resto dos registros e as chaves do TLS, que abrem o pcap. Nunca lanca. */
export async function finishNetwork(sessionId: string): Promise<void> {
  try {
    await collectNetwork(sessionId);
    const session = await prisma.sandboxSession.findUnique({
      where: { id: sessionId },
      select: { vmid: true, network: true, entryId: true },
    });
    if (!session?.vmid || session.network === 'isolated') return;
    const keys = await runnerNetworkFile(session.vmid, 'keys');
    if (!keys?.length) return;
    const key = `sandbox/${session.entryId}/${sessionId}/chaves-tls.log`;
    await s3.send(
      new PutObjectCommand({
        Bucket: env.S3_BUCKET,
        Key: key,
        Body: keys,
        ContentType: 'text/plain',
      }),
    );
    await prisma.sandboxSession.update({ where: { id: sessionId }, data: { tlsKeysKey: key } });
  } catch (err) {
    log.warn(`[rede] última leitura do ambiente ${sessionId} falhou: ${reason(err)}`);
  }
}

/** Chaves TLS guardadas de uma amostra (a lixeira apaga junto). */
export async function tlsKeysOf(entryId: string): Promise<string[]> {
  const rows = await prisma.sandboxSession.findMany({
    where: { entryId, tlsKeysKey: { not: null } },
    select: { tlsKeysKey: true },
  });
  return rows.map((r) => r.tlsKeysKey!);
}

/** Quem fez a conexao: pelo destino e, sem isso no Sysmon, por quem consultou o nome. */
export function eventOwners(
  e: Pick<NetworkEvent, 'kind' | 'dst' | 'dstPort' | 'host'>,
  owners: NetworkOwners,
): NetworkOwner[] {
  const byName = e.host ? owners.names[e.host.toLowerCase()] : undefined;
  if (e.kind === 'dns') return byName ?? [];
  const byPeer =
    e.dst && e.dstPort ? owners.endpoints[endpointKey(`${e.dst}:${e.dstPort}`)] : undefined;
  return byPeer ?? byName ?? [];
}

export async function networkEvents(
  sessionId: string,
  { kinds, skip = 0, take }: { kinds?: readonly string[]; skip?: number; take?: number } = {},
): Promise<NetworkEvent[]> {
  const rows = await prisma.sandboxNetworkEvent.findMany({
    where: { sessionId, ...(kinds && { kind: { in: [...kinds] } }) },
    orderBy: { seq: 'asc' },
    skip,
    take,
  });
  return rows.map((r) => ({ ...r, data: r.data as NetworkData }));
}

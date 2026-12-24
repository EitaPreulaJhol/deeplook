import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { GetObjectCommand } from '@aws-sdk/client-s3';

import { env } from '../env';
import type { Entry, Prisma, SandboxSession } from '../generated/prisma/client';
import { MONITOR_FILES, monitorAvailable, monitorPath } from './api-monitor';
import { recordEvent } from './events';
import { log, reason } from './log';
import { reconcileCaptures, startCapture, stopCapture } from './network-capture';
import { finishNetwork } from './network-events';
import { prisma } from './prisma';
import { s3 } from './s3';
import { androidAvailable } from './sandbox-android';
import { collectArtifacts, startArtifactCollector } from './sandbox-artifacts';
import { startAuto } from './sandbox-auto';
import {
  control,
  controlNode,
  runnerProfiles,
  SandboxControlError,
  uploadIso,
  waitTask,
} from './sandbox-control';
import { type GuestOs, sampleOs } from './sandbox-linux';
import { type NetworkMode, networkOptions, startNetwork } from './sandbox-network';
import { startReboot } from './sandbox-reboot';
import { storeRecording } from './sandbox-recording';
import { startWatch } from './sandbox-watch';

const execFileAsync = promisify(execFile);

/** Prefixo dos volumes ISO criados pelo DeepLook (usado na limpeza). */
const ISO_PREFIX = 'deeplook-';

/**
 * Identidade desta instancia do DeepLook no runner: guardada no proprio banco (o .env pode ser o
 * mesmo em duas instalacoes), vai numa etiqueta das VMs e no nome das ISOs que ela cria. A limpeza
 * so apaga o que tem a marca dela: duas instancias no mesmo runner, com a mesma SANDBOX_TAG,
 * apagavam uma as VMs desligadas e as ISOs da outra a cada subida da API (visto no teste real: a
 * ISO de um ambiente ligado de outra instancia sumiu).
 */
const INSTANCE_KEY = 'sandboxInstance';
let instance: string | null = null;

export async function sandboxInstance(): Promise<string> {
  if (instance) return instance;
  const read = async () => {
    const row = await prisma.systemSetting.findUnique({ where: { key: INSTANCE_KEY } });
    return typeof row?.value === 'string' && /^[a-f0-9]{8}$/.test(row.value) ? row.value : null;
  };
  let value = await read();
  if (!value) {
    const fresh = randomBytes(4).toString('hex');
    // Duas chamadas ao mesmo tempo: fica a que gravou primeiro.
    await prisma.systemSetting
      .create({ data: { key: INSTANCE_KEY, value: fresh } })
      .catch(() => undefined);
    value = (await read()) ?? fresh;
  }
  instance = value;
  return value;
}

/** Etiqueta das VMs desta instancia (o runner aceita letras minusculas, digitos e hifen). */
const instanceTag = (id: string) => `dl-${id}`;
/** Prefixo das ISOs desta instancia. */
const instanceIsoPrefix = (id: string) => `${ISO_PREFIX}${id}-`;

/** Sessoes com provisionamento em andamento neste processo (trava simples). */
const provisioning = new Set<string>();

export const ACTIVE_STATUSES: SandboxSession['status'][] = [
  'REQUESTED',
  'PROVISIONING',
  'RUNNING',
  'STOPPING',
];

export function isActive(status: SandboxSession['status']): boolean {
  return ACTIVE_STATUSES.includes(status);
}

/** Nome da VM no runner (precisa ser "DNS-like": letras, digitos e hifen). */
function vmName(entry: Entry): string {
  const stamp = (entry.sha256 ?? entry.id)
    .replace(/[^a-z0-9]/gi, '')
    .slice(0, 8)
    .toLowerCase();
  const rand = Math.random().toString(36).slice(2, 6);
  return `${env.SANDBOX_TAG}-${stamp}-${rand}`;
}

/** Nome do arquivo ISO no storage (unico por sessao, com a marca desta instancia). */
function isoTarget(sessionId: string, id: string): { filename: string; volume: string } {
  const filename = `${instanceIsoPrefix(id)}${sessionId}.iso`;
  return { filename, volume: `${env.SANDBOX_ISO_STORAGE}:iso/${filename}` };
}

/** Nome seguro para o arquivo dentro do ISO (mantem a extensao). */
export function sampleFileName(entry: Pick<Entry, 'originalFilename'>): string {
  const raw = entry.originalFilename || 'amostra.bin';
  const cleaned = raw
    .replace(/[^\w.\- ]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || 'amostra.bin';
}

async function setPhase(sessionId: string, phase: string): Promise<void> {
  await prisma.sandboxSession
    .update({ where: { id: sessionId }, data: { phase } })
    .catch(() => undefined);
}

async function failSession(sessionId: string, message: string): Promise<void> {
  const failed = await prisma.sandboxSession
    .update({
      where: { id: sessionId },
      data: { status: 'FAILED', phase: null, lastError: message.slice(0, 500) },
      select: { entryId: true },
    })
    .catch(() => null);
  // A captura, se chegou a comecar, sai do sniffer (plano pos-revisao, 5.4).
  await stopCapture(sessionId);
  // Falha no provisionamento entra no historico da amostra (autor: sistema).
  if (failed) {
    await recordEvent(prisma, {
      entryId: failed.entryId,
      actorId: null,
      type: 'SANDBOX_FAILED',
      detail: message.slice(0, 500),
    }).catch(() => undefined);
  }
}

/** Sessao ativa (nao finalizada) de uma amostra. */
export async function activeSessionForEntry(entryId: string) {
  return prisma.sandboxSession.findFirst({
    where: { entryId, status: { in: ACTIVE_STATUSES } },
    orderBy: { createdAt: 'desc' },
    include: {
      analyst: { select: { id: true, displayName: true } },
      entry: { select: { id: true, title: true } },
    },
  });
}

/**
 * A sessao mais recente da amostra, ativa ou nao: o painel mostra o ambiente em andamento e, depois
 * que ele encerra, os artefatos dele (prints, processos, Sysmon, captura), que ficam com a amostra.
 */
export async function latestSessionForEntry(entryId: string) {
  return prisma.sandboxSession.findFirst({
    where: { entryId },
    orderBy: { createdAt: 'desc' },
    include: {
      analyst: { select: { id: true, displayName: true } },
      entry: { select: { id: true, title: true } },
    },
  });
}

export async function countActive(): Promise<{
  total: number;
  perAnalyst: (id: string) => Promise<number>;
}> {
  const total = await prisma.sandboxSession.count({ where: { status: { in: ACTIVE_STATUSES } } });
  return {
    total,
    perAnalyst: (analystId: string) =>
      prisma.sandboxSession.count({
        where: { analystId, auto: false, status: { in: ACTIVE_STATUSES } },
      }),
  };
}

export type CreateSessionResult =
  { ok: true; session: SandboxSession } | { ok: false; code: number; error: string };

/** O sistema em que a amostra roda (lib/sandbox-linux.ts). */
export function entryOs(entry: Pick<Entry, 'originalFilename' | 'staticInfo'>): GuestOs {
  const info = entry.staticInfo as {
    detectedType?: { id: string } | null;
    script?: { language?: string } | null;
  } | null;
  return sampleOs(entry.originalFilename, info?.detectedType?.id, info?.script?.language);
}

/** O perfil pedido, ou o primeiro template do sistema da amostra. */
async function targetProfile(
  entry: Entry,
  chosen: string | undefined,
): Promise<{ ok: true; profile: string; os: GuestOs } | { ok: false; error: string }> {
  const os = entryOs(entry);
  // Um runner que nao lista os perfis (antigo, ou fora do ar) so tem o ativo, de Windows.
  const profiles = await runnerProfiles().catch(() => []);
  if (chosen) {
    return {
      ok: true,
      profile: chosen,
      os: profiles.find((p) => p.id === chosen)?.os ?? 'windows',
    };
  }
  const active = profiles.find((p) => p.active) ?? { id: env.QEMU_PROFILE, os: 'windows' as const };
  if (active.os === os) return { ok: true, profile: active.id, os };
  const other = profiles.find((p) => p.os === os);
  if (other) return { ok: true, profile: other.id, os };
  return os === 'linux'
    ? {
        ok: false,
        error: 'Esta amostra é de Linux, e o runner não tem um template Linux (docs/sandbox).',
      }
    : os === 'android'
      ? {
          ok: false,
          error:
            'Esta amostra é de Android, e o runner não tem um template Android (docs/sandbox).',
        }
      : { ok: false, error: 'O runner não tem um template Windows.' };
}

/** Cria a sessao de sandbox e dispara o provisionamento em background. */
export async function createSession(
  entry: Entry,
  analystId: string,
  {
    autoRun = false,
    minutes = env.SANDBOX_TTL_MINUTES,
    capture = true,
    memoryDump = false,
    args,
    dllExport,
    network,
    tlsInspect = true,
    interact = false,
    reboot = false,
    apiMonitor,
    auto = false,
    profile: chosen,
    locale,
    browser,
  }: {
    autoRun?: boolean;
    /** Duracao pedida no dialogo de inicio, ate o SANDBOX_TTL_MINUTES (o painel estende). */
    minutes?: number;
    /** Captura de rede, quando configurada; o analista pode desliga-la para este ambiente. */
    capture?: boolean;
    /** Dump de memoria da amostra depois da execucao automatica (plans/novas-analises, item 3). */
    memoryDump?: boolean;
    /** Argumentos da amostra e funcao da DLL, na execucao automatica. */
    args?: string;
    dllExport?: string;
    /** Modo de rede (lib/sandbox-network.ts); sem escolha, o SANDBOX_NETWORK. */
    network?: NetworkMode;
    /** Abrir o TLS no modo internet (no simulado, sempre). */
    tlsInspect?: boolean;
    /** Usuario simulado e reinicio do Windows, na execucao automatica. */
    interact?: boolean;
    reboot?: boolean;
    /** Monitor de API na amostra: no Windows, so se pedido; no Android, sempre que ele existe. */
    apiMonitor?: boolean;
    /** Aberto pela fila do envio: fora do limite por pessoa. */
    auto?: boolean;
    /** Idioma e pais da VM (lib/sandbox-locale.ts). */
    locale?: string;
    /** Navegador que abre um link. */
    browser?: string;
    /** Perfil de hardware/template do clone (templates/<id>). */
    profile?: string;
  } = {},
): Promise<CreateSessionResult> {
  if (entry.type === 'FILE' && entry.filePurgedAt) {
    return {
      ok: false,
      code: 410,
      error: 'O arquivo desta amostra foi expurgado pela política de retenção.',
    };
  }
  const link = entry.type === 'URL' && entry.url;
  if (!link && !entry.storageKey) {
    return { ok: false, code: 400, error: 'Esta amostra não tem arquivo nem link para abrir.' };
  }

  const existing = await activeSessionForEntry(entry.id);
  if (existing) {
    return { ok: false, code: 409, error: 'Já existe um ambiente ativo para esta amostra.' };
  }

  const active = await countActive();
  if (active.total >= env.SANDBOX_MAX_ACTIVE) {
    return {
      ok: false,
      code: 409,
      error: `Limite de ${env.SANDBOX_MAX_ACTIVE} ambientes ativos atingido. Descarte um ambiente antes de criar outro.`,
    };
  }
  const mine = auto ? 0 : await active.perAnalyst(analystId);
  if (mine >= env.SANDBOX_MAX_PER_USER) {
    return {
      ok: false,
      code: 409,
      error: `Você já tem ${mine} ambiente(s) ativo(s) (limite: ${env.SANDBOX_MAX_PER_USER}).`,
    };
  }

  // O template: o que o analista escolheu ou o do sistema em que a amostra roda.
  const target = await targetProfile(entry, chosen);
  if (!target.ok) return { ok: false, code: 409, error: target.error };
  const { profile, os } = target;
  const windows = os === 'windows';
  if (link && !windows) {
    return { ok: false, code: 409, error: 'Um link só abre numa VM Windows.' };
  }
  // Um link so tem o que mostrar aberto; e o despejo da memoria de um navegador nao diz nada.
  if (link) {
    autoRun = true;
    memoryDump = false;
    apiMonitor = false;
  }

  const available = await networkOptions();
  const mode = network ?? available.default;
  if (!available.modes.includes(mode)) {
    return { ok: false, code: 409, error: 'O runner não oferece esse modo de rede agora.' };
  }

  const session = await prisma.sandboxSession.create({
    data: {
      entryId: entry.id,
      analystId,
      node: controlNode(),
      profile,
      os,
      name: vmName(entry),
      status: 'REQUESTED',
      network: mode,
      tlsInspect: mode === 'fake' || (mode === 'internet' && tlsInspect),
      phase: 'na-fila',
      locale: locale ?? null,
      browser: (link && browser) || null,
      expiresAt: new Date(Date.now() + Math.min(minutes, env.SANDBOX_TTL_MINUTES) * 60_000),
      ...(autoRun ? { autoRun: 'PENDING' as const } : {}),
      ...(capture ? {} : { captureOff: true }),
      ...(autoRun && memoryDump && windows && env.SANDBOX_MEMDUMP_MAX_MB > 0
        ? { memoryDump: true }
        : {}),
      ...(autoRun
        ? {
            autoRunArgs: args || null,
            autoRunExport: (windows && dllExport) || null,
            interact: interact && os !== 'linux',
            apiMonitor:
              os === 'android'
                ? (apiMonitor ?? true) && androidAvailable()
                : Boolean(apiMonitor) && windows && monitorAvailable(),
            reboot,
          }
        : {}),
      ...(auto ? { auto: true } : {}),
    },
  });

  void provision(session.id).catch(async (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    await failSession(session.id, message);
  });

  return { ok: true, session };
}

export async function getSession(id: string) {
  return prisma.sandboxSession.findUnique({
    where: { id },
    include: {
      entry: {
        select: {
          id: true,
          title: true,
          sha256: true,
          originalFilename: true,
          fileSize: true,
          owner: { select: { id: true, displayName: true } },
        },
      },
      analyst: { select: { id: true, displayName: true } },
    },
  });
}

export async function listSessions(where: Prisma.SandboxSessionWhereInput) {
  return prisma.sandboxSession.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: 50,
    include: {
      entry: { select: { id: true, title: true, sha256: true } },
      analyst: { select: { id: true, displayName: true } },
    },
  });
}

async function runGenisoimage(payloadDir: string, outFile: string): Promise<void> {
  try {
    await execFileAsync(
      'genisoimage',
      ['-quiet', '-J', '-R', '-V', 'DATA', '-o', outFile, payloadDir],
      { timeout: 10 * 60_000 },
    );
  } catch (err) {
    const e = err as { code?: string; stderr?: string; message?: string };
    if (e.code === 'ENOENT') {
      throw new Error(
        'genisoimage nao encontrado na imagem da API (o Dockerfile instala o pacote genisoimage).',
        { cause: err },
      );
    }
    throw new Error(
      `Falha ao gerar a ISO da amostra: ${e.stderr || e.message || 'erro desconhecido'}`,
      { cause: err },
    );
  }
}

/**
 * Baixa a amostra do MinIO e monta uma ISO9660 (Joliet + Rock Ridge) so com a
 * amostra. Sem SHA-256, sem LEIA-ME e com label generico: o guest nao deve
 * encontrar nenhuma pista do laboratorio na midia.
 */
async function buildSampleIso(
  entry: Entry,
  monitor: boolean,
): Promise<{ path: string; size: number; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'deeplook-iso-'));
  const payloadDir = join(dir, 'payload');
  await mkdir(payloadDir, { recursive: true });

  const name = sampleFileName(entry);
  const samplePath = join(payloadDir, name);

  const obj = await s3.send(
    new GetObjectCommand({
      Bucket: entry.bucket || env.S3_BUCKET,
      Key: entry.storageKey as string,
    }),
  );
  await pipeline(obj.Body as NodeJS.ReadableStream, createWriteStream(samplePath));

  // O monitor de API vai no mesmo CD, que o lancador ejeta antes de abrir a amostra.
  if (monitor) {
    for (const file of MONITOR_FILES) await copyFile(monitorPath(file), join(payloadDir, file));
  }

  const isoPath = join(dir, 'sample.iso');
  await runGenisoimage(payloadDir, isoPath);
  const info = await stat(isoPath);

  return { path: isoPath, size: info.size, dir };
}

/** Clona o template; se o linked clone nao for possivel, refaz como copia cheia. */
async function cloneTemplate(vmid: number, name: string, profile: string): Promise<void> {
  const path = `/nodes/${controlNode()}/qemu/${env.SANDBOX_TEMPLATE_VMID}/clone`;
  const base = { newid: vmid, name, profile };

  try {
    const upid = await control<string>(path, { method: 'POST', body: { ...base, full: false } });
    await waitTask(upid);
    return;
  } catch (err) {
    // Permissao nao melhora com copia cheia: devolve o erro do runner como veio
    // (senao a falta de VM.Allocate em /vms vira so um clone completo falhando).
    if (
      err instanceof SandboxControlError &&
      (err.controlStatus === 401 || err.controlStatus === 403)
    )
      throw err;
    // Sem snapshot no template o linked clone falha: limpa e tenta copia cheia.
    await control(`/nodes/${controlNode()}/qemu/${vmid}`, {
      method: 'DELETE',
      body: { purge: true },
    }).catch(() => undefined);
    const upid = await control<string>(path, {
      method: 'POST',
      body: { ...base, profile, full: true },
    });
    await waitTask(upid);
  }
}

/** Pipeline completo: ISO -> upload -> clone -> config -> start. */
export async function provision(sessionId: string): Promise<void> {
  if (provisioning.has(sessionId)) return;
  provisioning.add(sessionId);

  let tempDir: string | null = null;

  try {
    const session = await prisma.sandboxSession.findUnique({
      where: { id: sessionId },
      include: { entry: true },
    });
    if (!session) return;
    const entry = session.entry;

    await prisma.sandboxSession.update({
      where: { id: sessionId },
      data: { status: 'PROVISIONING', lastError: null },
    });

    // 1. Gera a ISO com a amostra dentro.
    // Um link nao tem arquivo: a VM sobe sem CD, e o navegador o abre na execucao.
    let cdrom: string | null = null;
    if (entry.storageKey) {
      await setPhase(sessionId, 'gerando-iso');
      const iso = await buildSampleIso(entry, session.apiMonitor && session.os === 'windows');
      tempDir = iso.dir;

      // 2. Sobe a ISO para o storage do runner.
      await setPhase(sessionId, 'enviando-iso');
      const { filename, volume } = isoTarget(sessionId, await sandboxInstance());
      const uploadUpid = await uploadIso(filename, createReadStream(iso.path), iso.size);
      await prisma.sandboxSession.update({
        where: { id: sessionId },
        data: { upid: uploadUpid, isoVolume: volume },
      });
      await waitTask(uploadUpid, 30 * 60_000);
      cdrom = volume;
    }

    // 3. Clona o template.
    await setPhase(sessionId, 'clonando');
    const nextId = Number(await control<string>('/cluster/nextid'));
    await prisma.sandboxSession.update({
      where: { id: sessionId },
      data: { vmid: nextId, node: controlNode() },
    });
    await cloneTemplate(nextId, session.name, session.profile ?? env.QEMU_PROFILE);

    // 4. Configura a VM (nome, etiqueta e a ISO como CD-ROM somente leitura).
    await setPhase(sessionId, 'configurando');
    await control(`/nodes/${controlNode()}/qemu/${nextId}/config`, {
      method: 'PUT',
      body: {
        name: session.name,
        description: `DeepLook sandbox | amostra ${entry.id} | sha256 ${entry.sha256 ?? '-'} | sessao ${session.id}`,
        // A etiqueta de sempre e a desta instancia (a limpeza so apaga o que tem a dela).
        tags: `${env.SANDBOX_TAG};${instanceTag(await sandboxInstance())}`,
        // media=cdrom ja cria um CD-ROM somente leitura no QEMU. O barramento IDE
        // (ide2) NAO aceita o sub-campo ro=1 (so o SCSI aceita); manda-lo faz o runner
        // responder "ide2.ro: property is not defined in schema".
        ...(cdrom && { ide2: `${cdrom},media=cdrom` }),
        ...(session.network !== 'isolated' && {
          network: session.network,
          tls_inspect: session.tlsInspect ? 1 : 0,
        }),
      },
    });

    // 4b. Captura de rede (plano pos-revisao, 5.4): antes de ligar, para pegar o trafego desde o
    // boot. Nunca derruba o ambiente; sem o MikroTik configurado, nao faz nada.
    if (!session.captureOff) await startCapture(sessionId, controlNode(), nextId);

    // 5. Liga a VM.
    await setPhase(sessionId, 'iniciando');
    const startUpid = await control<string>(`/nodes/${controlNode()}/qemu/${nextId}/status/start`, {
      method: 'POST',
    });
    await waitTask(startUpid);

    await prisma.sandboxSession.update({
      where: { id: sessionId },
      data: { status: 'RUNNING', phase: null, startedAt: new Date(), lastError: null },
    });
  } finally {
    provisioning.delete(sessionId);
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function currentStatus(node: string, vmid: number): Promise<string | null> {
  try {
    const data = await control<{ status?: string }>(`/nodes/${node}/qemu/${vmid}/status/current`);
    return data?.status ?? null;
  } catch {
    return null;
  }
}

async function waitStopped(node: string, vmid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await currentStatus(node, vmid)) !== 'running') return;
    await sleep(1500);
  }
}

/** Nome do arquivo dentro do volume (`local:iso/x.iso` -> `x.iso`). */
function baseName(volid: string): string {
  const afterColon = volid.includes(':') ? volid.slice(volid.indexOf(':') + 1) : volid;
  const parts = afterColon.split('/');
  return parts[parts.length - 1];
}

async function deleteIso(volume: string): Promise<void> {
  try {
    await control(
      `/nodes/${controlNode()}/storage/${env.SANDBOX_ISO_STORAGE}/content/${encodeURIComponent(volume)}`,
      { method: 'DELETE' },
    );
  } catch {
    /* ISO ja removido: nao e erro */
  }
}

/**
 * Encerra a sessao: desliga a VM, destroi o clone e apaga o ISO da amostra.
 * Nunca lanca: usado pelo reaper e pelo descarte manual.
 */
export async function dispose(
  sessionId: string,
  finalStatus: 'STOPPED' | 'EXPIRED' = 'STOPPED',
): Promise<void> {
  const session = await prisma.sandboxSession.findUnique({ where: { id: sessionId } });
  if (!session) return;

  await prisma.sandboxSession
    .update({ where: { id: sessionId }, data: { status: 'STOPPING', phase: 'encerrando' } })
    .catch(() => undefined);

  const node = session.node || controlNode();
  const vmid = session.vmid;

  if (vmid && session.status === 'RUNNING') {
    // 0. Ultima coleta de artefatos (revisao 3.7): o estado da tela e dos processos no fim.
    await collectArtifacts(sessionId, { final: true }).catch(() => undefined);
  }

  if (vmid) {
    // 1. Desligamento gracioso (o guest agent/ACPI cuida disso), com timeout.
    try {
      await control(`/nodes/${node}/qemu/${vmid}/status/shutdown`, {
        method: 'POST',
        body: { timeout: 20 },
      });
      await waitStopped(node, vmid, 30_000);
    } catch {
      /* segue para o desligamento a forca */
    }

    // 2. Se ainda estiver ligada, derruba.
    if ((await currentStatus(node, vmid)) === 'running') {
      try {
        const upid = await control<string>(`/nodes/${node}/qemu/${vmid}/status/stop`, {
          method: 'POST',
        });
        await waitTask(upid, 60_000);
      } catch {
        /* ignora: a destruicao abaixo resolve */
      }
    }

    // 3. Captura de rede (plano pos-revisao, 5.4): com a VM desligada, o pcap esta completo.
    // Antes de destruir a VM: no runner QEMU o arquivo vive na pasta dela.
    await stopCapture(sessionId);
    await finishNetwork(sessionId);

    // A gravacao da tela tambem vive na pasta da VM.
    await storeRecording(sessionId, session.entryId, node, vmid);

    // 4. Destroi a VM e os discos do clone.
    try {
      const upid = await control<string>(`/nodes/${node}/qemu/${vmid}`, {
        method: 'DELETE',
        body: { purge: true, 'destroy-unreferenced-disks': true },
      });
      await waitTask(upid, 120_000);
    } catch (err) {
      log.warn(`[sandbox] falha ao destruir a VM ${vmid}: ${reason(err)}`);
    }
  } else {
    // Sem VM (falha antes do clone), a captura ainda pode ter uma linha para fechar.
    await stopCapture(sessionId);
  }

  // 5. Apaga o ISO da amostra.
  if (session.isoVolume) await deleteIso(session.isoVolume);

  await prisma.sandboxSession.update({
    where: { id: sessionId },
    data: { status: finalStatus, phase: null, stoppedAt: new Date() },
  });
}

/**
 * Encerra os ambientes de quem perdeu o acesso (suspensa ou sem o papel de analista). Em
 * segundo plano, porque desligar a VM leva minutos; as rotas ja recusam a pessoa antes.
 */
export function closeSessionsOf(
  analystId: string,
  log: { error: (obj: object, msg: string) => void },
): void {
  void prisma.sandboxSession
    .findMany({
      where: { analystId, auto: false, status: { in: ACTIVE_STATUSES } },
      select: { id: true, entryId: true },
    })
    .then((sessions) =>
      Promise.all(
        sessions.map(async ({ id, entryId }) => {
          await dispose(id, 'STOPPED');
          await recordEvent(prisma, {
            entryId,
            actorId: null,
            type: 'SANDBOX_CLOSED',
            detail: 'acesso do analista removido',
          });
        }),
      ),
    )
    .catch((err: unknown) => log.error({ err }, '[sandbox] falha ao encerrar ambientes'));
}

/** Encerra todas as sessoes cujo TTL venceu. */
export async function reapExpired(): Promise<number> {
  const expired = await prisma.sandboxSession.findMany({
    where: { status: { in: ACTIVE_STATUSES }, expiresAt: { lt: new Date() } },
    select: { id: true, entryId: true, auto: true },
  });

  for (const item of expired) {
    // O automatico acabou o que tinha a fazer: nao "expirou".
    await dispose(item.id, item.auto ? 'STOPPED' : 'EXPIRED')
      .then(() =>
        // Encerramento automatico: o "autor" do evento e o sistema (actorId null).
        recordEvent(prisma, {
          entryId: item.entryId,
          actorId: null,
          type: 'SANDBOX_CLOSED',
          detail: item.auto ? 'fim da análise automática' : 'expirado',
        }),
      )
      .catch((err: unknown) => {
        log.warn(`[sandbox] falha ao expirar ${item.id}: ${reason(err)}`);
      });
  }

  if (expired.length) {
    log.info(`[sandbox] reaper encerrou ${expired.length} ambiente(s) expirado(s).`);
  }
  return expired.length;
}

/** Provisionamentos interrompidos (API reiniciada) viram FAILED. */
export async function recoverStuckSessions(): Promise<number> {
  const cutoff = new Date(Date.now() - 15 * 60_000);
  const stuck = await prisma.sandboxSession.findMany({
    where: { status: { in: ['REQUESTED', 'PROVISIONING'] }, updatedAt: { lt: cutoff } },
    select: { id: true },
  });
  // Um a um (sao poucos): cada falha tambem vai para o historico da amostra.
  for (const session of stuck) {
    await failSession(session.id, 'Provisionamento interrompido (API reiniciada). Tente de novo.');
  }
  return stuck.length;
}

/**
 * Limpa o que sobrou de execucoes anteriores: VMs com a nossa etiqueta e
 * ISOs `deeplook-*` que nao pertencem a nenhuma sessao ativa. Com `dryRun`, so conta (o
 * Monitoramento mostra as orfas pela mesma regra; plans/monitoramento, item 1).
 */
export async function reconcileOrphans({ dryRun = false } = {}): Promise<{
  vms: number;
  isos: number;
}> {
  const active = await prisma.sandboxSession.findMany({
    where: { status: { in: ACTIVE_STATUSES } },
    select: { vmid: true, isoVolume: true },
  });
  const activeVmids = new Set(
    active.map((s) => s.vmid).filter((v): v is number => typeof v === 'number'),
  );
  const activeIsos = new Set(
    active
      .map((s) => s.isoVolume)
      .filter((v): v is string => Boolean(v))
      .map(baseName),
  );

  const own = await sandboxInstance();
  let vms = 0;
  let isos = 0;
  // Com a etiqueta do sandbox mas sem a marca desta instancia: de outra instalacao no mesmo
  // runner, ou anterior a marca. Ficam, e so vao para o log.
  let foreign = 0;

  try {
    const list = await control<{ vmid: number; name?: string; tags?: string; template?: number }[]>(
      `/nodes/${controlNode()}/qemu`,
    );
    for (const vm of list ?? []) {
      // O template (e qualquer outro template do node) nunca e orfao: o clone herda a etiqueta.
      if (vm.vmid === env.SANDBOX_TEMPLATE_VMID || vm.template) continue;
      const tags = (vm.tags ?? '').split(';');
      const sandbox =
        tags.includes(env.SANDBOX_TAG) || (vm.name ?? '').startsWith(`${env.SANDBOX_TAG}-`);
      if (!sandbox || activeVmids.has(vm.vmid)) continue;
      if (!tags.includes(instanceTag(own))) {
        foreign += 1;
        continue;
      }
      if (dryRun) {
        vms += 1;
        continue;
      }
      try {
        await control(`/nodes/${controlNode()}/qemu/${vm.vmid}`, {
          method: 'DELETE',
          body: { purge: true },
        });
        vms += 1;
      } catch {
        /* ignora VM que ja sumiu */
      }
    }
  } catch (err) {
    log.warn(`[sandbox] nao foi possivel listar VMs: ${reason(err)}`);
  }

  try {
    const list = await control<{ volid: string }[]>(
      `/nodes/${controlNode()}/storage/${env.SANDBOX_ISO_STORAGE}/content?content=iso`,
    );
    for (const item of list ?? []) {
      const name = baseName(item.volid);
      if (!name.startsWith(ISO_PREFIX) || activeIsos.has(name)) continue;
      if (!name.startsWith(instanceIsoPrefix(own))) {
        foreign += 1;
        continue;
      }
      if (!dryRun) await deleteIso(item.volid);
      isos += 1;
    }
  } catch (err) {
    log.warn(`[sandbox] nao foi possivel listar ISOs: ${reason(err)}`);
  }

  if (dryRun) return { vms, isos };
  if (vms || isos) {
    log.info(`[sandbox] reconciliacao removeu ${vms} VM(s) e ${isos} ISO(s) orfaos.`);
  }
  if (foreign) {
    log.info(
      `[sandbox] reconciliacao manteve ${foreign} VM(s)/ISO(s) do sandbox sem a marca desta instancia (${instanceTag(own)}).`,
    );
  }
  return { vms, isos };
}

/**
 * Inicializacao do sandbox, que roda DEPOIS de a API comecar a escutar: com o
 * runner fora do ar, cada chamada espera o tempo-limite, e o login nao pode
 * ficar parado por isso. Ate a limpeza inicial terminar, nenhuma sessao nova e
 * criada (senao a VM recem-criada pareceria orfa e seria apagada).
 */
let ready = false;

export function sandboxReady(): boolean {
  return ready;
}

export async function initSandbox(log: {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (obj: object, msg: string) => void;
}): Promise<void> {
  try {
    const stuck = await recoverStuckSessions();
    if (stuck) log.warn(`[sandbox] ${stuck} provisionamento(s) travado(s) marcados como falha.`);
    const orphans = await reconcileOrphans();
    if (orphans.vms || orphans.isos) {
      log.warn(
        `[sandbox] limpeza inicial: ${orphans.vms} VM(s) e ${orphans.isos} ISO(s) removidos.`,
      );
    }
    // Captura de rede (plano pos-revisao, 5.4): sniffer e netcap conferidos com o banco.
    await reconcileCaptures();
    startSandboxReaper();
    // Artefatos (revisao 3.7): print e processos dos ambientes em execucao.
    startArtifactCollector();
    // A CA da rede nos ambientes em que o analista roda a amostra a mao.
    startNetwork();
    // Dump na injecao, reinicio do Windows e a fila automatica do envio.
    startWatch();
    startReboot();
    startAuto();
  } catch (err) {
    log.error({ err }, '[sandbox] falha ao inicializar o sandbox');
  } finally {
    ready = true;
  }
}

/** Liga o reaper (roda a cada minuto enquanto a API estiver de pe). */
export function startSandboxReaper(): void {
  const timer = setInterval(() => {
    void reapExpired().catch((err: unknown) => {
      log.warn(`[sandbox] reaper falhou: ${reason(err)}`);
    });
  }, 60_000);
  timer.unref();
}

import { canonicalIpv6 } from './ioc-normalize';
import { prisma } from './prisma';
import { baseName, type SampleTree } from './sample-tree';

/**
 * Que processo fez cada conexao. O pcap e gravado fora da VM e nao sabe de processos; o Sysmon sabe
 * (evento 3, conexao, e 22, consulta DNS). O cruzamento e pelo destino (IP e porta) e pelo nome
 * consultado, sem a hora: os dois relogios sao diferentes. Se dois processos falaram com o mesmo
 * destino, aparecem os dois.
 */

export interface NetworkOwner {
  image: string;
  /** E da amostra (ou ligado a ela). */
  sample: boolean;
}

export interface NetworkOwners {
  /** Por destino, como o Suricata o escreve: `ip:porta`. */
  endpoints: Record<string, NetworkOwner[]>;
  /** Por nome consultado, em minusculas. */
  names: Record<string, NetworkOwner[]>;
}

export interface OwnerEvent {
  eventId: number;
  time: Date;
  image: string | null;
  processGuid: string | null;
  data: Record<string, string | null>;
}

/** `ip:porta` numa forma so: o Sysmon e o Suricata abreviam o IPv6 de jeitos diferentes. */
export function endpointKey(endpoint: string): string {
  const cut = endpoint.lastIndexOf(':');
  const ip = endpoint.slice(0, cut);
  return `${ip.includes(':') ? (canonicalIpv6(ip) ?? ip.toLowerCase()) : ip}${endpoint.slice(cut)}`;
}

export function ownersOf(events: OwnerEvent[], tree: SampleTree): NetworkOwners {
  const endpoints = new Map<string, NetworkOwner[]>();
  const names = new Map<string, NetworkOwner[]>();
  for (const e of events) {
    if (!e.image) continue;
    const d = e.data;
    const [map, key] =
      e.eventId === 22
        ? [names, d.QueryName?.toLowerCase()]
        : [
            endpoints,
            d.DestinationIp && d.DestinationPort
              ? endpointKey(`${d.DestinationIp}:${d.DestinationPort}`)
              : null,
          ];
    if (!key) continue;
    const image = baseName(e.image);
    const sample = tree.has(e.processGuid, e.time);
    const list = map.get(key) ?? [];
    map.set(key, list);
    const known = list.find((o) => o.image === image);
    if (!known) list.push({ image, sample });
    else known.sample ||= sample;
  }
  return { endpoints: Object.fromEntries(endpoints), names: Object.fromEntries(names) };
}

export async function networkOwners(sessionId: string, tree: SampleTree): Promise<NetworkOwners> {
  const rows = await prisma.sandboxSysmonEvent.findMany({
    where: { sessionId, eventId: { in: [3, 22] } },
    orderBy: { time: 'asc' },
    select: { eventId: true, time: true, image: true, processGuid: true, data: true },
  });
  return ownersOf(
    rows.map((r) => ({ ...r, data: r.data as OwnerEvent['data'] })),
    tree,
  );
}

type Row = { dst?: string | null; src?: string | null; name?: string | null };

/**
 * O resultado do Suricata com o processo de cada linha (`by`). No arquivo transferido, quem o
 * recebeu ou mandou; no DNS, quem consultou o nome.
 */
export function withOwners<T extends object>(result: T, owners: NetworkOwners): T {
  const peer = (endpoint: string | null | undefined) =>
    endpoint ? owners.endpoints[endpointKey(endpoint)] : undefined;
  const out = { ...result } as Record<string, unknown>;
  for (const list of ['alerts', 'http', 'tls', 'flows', 'files', 'dns']) {
    const rows = out[list];
    if (!Array.isArray(rows)) continue;
    out[list] = (rows as Row[]).map((r) => ({
      ...r,
      by:
        (list === 'dns'
          ? owners.names[(r.name ?? '').toLowerCase()]
          : (peer(r.dst) ?? peer(r.src))) ?? [],
    }));
  }
  return out as T;
}

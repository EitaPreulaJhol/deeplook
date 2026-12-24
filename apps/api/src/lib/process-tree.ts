import type { Behavior, BehaviorLevel } from './behavior';
import { prisma } from './prisma';
import type { SampleTree, SampleVia } from './sample-tree';
import type { SigmaHitView } from './sigma-store';
import { apiTime, kindOf, sysmonOffset, type TimelineKind } from './sysmon-store';

/**
 * A arvore de processos da amostra: quem abriu quem, com o que cada um fez (contagem por tipo de
 * evento) e o que ha de grave nele (comportamentos e deteccoes Sigma). E a mesma arvore que decide o
 * que e da amostra (lib/sample-tree.ts): o que foi ligado por injecao, tarefa, WMI... entra com o motivo.
 */

/** Processos numa arvore: um script que abre milhares nao trava a tela. */
const NODES_MAX = 500;

export interface ProcessNode {
  guid: string;
  /** O pai, se ele tambem esta na lista. */
  parent: string | null;
  pid: number | null;
  image: string | null;
  cmd: string | null;
  user: string | null;
  integrity: string | null;
  cwd: string | null;
  sha256: string | null;
  /** O que o programa diz de si: descricao, empresa, versao e o nome original. */
  description: string | null;
  company: string | null;
  version: string | null;
  originalName: string | null;
  /** Quem o abriu, mesmo de fora da arvore. */
  openedBy: { image: string; pid: number | null } | null;
  time: string;
  via: SampleVia;
  /** O processo da amostra que o ligou (injecao, arquivo gravado...). */
  by: string | null;
  counts: Partial<Record<TimelineKind, number>>;
  apiCalls: number;
  behaviors: { id: string; level: BehaviorLevel }[];
  sigma: { title: string; level: string }[];
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() && v !== '-' ? v : null);

export async function processTree(
  sessionId: string,
  tree: SampleTree,
  behaviors: Behavior[],
  sigma: SigmaHitView[],
): Promise<{ total: number; nodes: ProcessNode[] }> {
  if (!tree.size) return { total: 0, nodes: [] };
  const guids = tree.guids();
  const [created, counted, calls, offsetMs] = await Promise.all([
    prisma.sandboxSysmonEvent.findMany({
      where: { sessionId, eventId: 1, processGuid: { in: guids } },
      orderBy: [{ time: 'asc' }, { recordId: 'asc' }],
      select: { time: true, processGuid: true, parentGuid: true, data: true },
    }),
    prisma.sandboxSysmonEvent.groupBy({
      by: ['processGuid', 'eventId'],
      where: { sessionId, ...tree.where() },
      _count: true,
    }),
    prisma.sandboxApiCall.groupBy({ by: ['pid'], where: { sessionId }, _count: true }),
    sysmonOffset(sessionId),
  ]);
  const counts = new Map<string, ProcessNode['counts']>();
  for (const c of counted) {
    const kind = kindOf(c.eventId);
    if (!c.processGuid || !kind || kind === 'process') continue;
    const of = counts.get(c.processGuid) ?? {};
    of[kind] = (of[kind] ?? 0) + c._count;
    counts.set(c.processGuid, of);
  }
  // O Linux registra dois eventos 1 com o mesmo GUID quando um processo troca de programa: vale o ultimo.
  const born = new Map(created.map((e) => [e.processGuid!, e]));
  const nodes = guids.map((guid): ProcessNode => {
    const m = tree.members.get(guid)!;
    const e = born.get(guid);
    const d = (e?.data ?? {}) as Record<string, unknown>;
    const parent = e?.parentGuid && e.parentGuid !== guid && tree.has(e.parentGuid, e.time);
    return {
      guid,
      parent: parent ? e.parentGuid : null,
      pid: m.pid,
      image: str(d.Image) ?? m.image,
      cmd: str(d.CommandLine),
      user: str(d.User),
      integrity: str(d.IntegrityLevel),
      cwd: str(d.CurrentDirectory),
      sha256: /SHA256=([0-9A-F]{64})/i.exec(str(d.Hashes) ?? '')?.[1].toLowerCase() ?? null,
      description: str(d.Description),
      company: str(d.Company),
      version: str(d.FileVersion),
      originalName: str(d.OriginalFileName),
      openedBy: str(d.ParentImage)
        ? { image: str(d.ParentImage)!, pid: Number(d.ParentProcessId) || null }
        : null,
      time: apiTime(m.at, offsetMs),
      via: m.via,
      by: m.by,
      counts: counts.get(guid) ?? {},
      apiCalls: calls.find((c) => c.pid === m.pid)?._count ?? 0,
      behaviors: behaviors
        .filter((b) => m.pid !== null && b.evidence.some((x) => x.pid === m.pid))
        .map(({ id, level }) => ({ id, level })),
      sigma: sigma
        .filter((h) => h.sample && m.pid !== null && h.pid === m.pid)
        .map(({ title, level }) => ({ title, level })),
    };
  });
  nodes.sort((a, b) => a.time.localeCompare(b.time));
  return { total: nodes.length, nodes: nodes.slice(0, NODES_MAX) };
}

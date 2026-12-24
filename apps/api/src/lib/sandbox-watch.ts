import { sandboxEnabled } from '../env';
import { log, reason } from './log';
import { prisma } from './prisma';
import { sampleTree } from './sample-tree';
import { sampleFileName } from './sandbox';
import { pollSysmon } from './sandbox-artifacts';
import { captureExits, captureMemory, memdumpEnabled } from './sandbox-memdump';

/**
 * O dump de memoria na hora certa. O dump agendado (SANDBOX_MEMDUMP_DELAY_S) chega tarde para a
 * amostra que injeta, entrega a carga e some. Nos primeiros minutos da execucao, o Sysmon e lido a
 * cada poucos segundos: uma thread remota ou um processo adulterado dispara o dump do alvo na hora.
 * Tambem busca o dump que o Windows tira quando a amostra termina. So com o dump pedido ao abrir.
 */

export const watchTiming = { tickMs: 8000, windowMs: 15 * 60_000, exitMs: 30_000 };

/** Os PIDs que acabaram de receber codigo da amostra e ainda nao foram despejados por isso. */
export async function injectedPids(sessionId: string, sampleName: string): Promise<number[]> {
  const tree = await sampleTree(sessionId, sampleName);
  if (!tree.size) return [];
  const pids = new Set<number>();
  for (const m of tree.members.values()) {
    if (m.via === 'injection' && m.pid !== null) pids.add(m.pid);
  }
  const tampered = await prisma.sandboxSysmonEvent.findMany({
    where: { sessionId, eventId: 25, ...tree.where() },
    select: { data: true },
  });
  for (const e of tampered) {
    const pid = Number((e.data as Record<string, unknown>).ProcessId);
    if (Number.isInteger(pid)) pids.add(pid);
  }
  if (!pids.size) return [];
  const done = await prisma.sandboxMemoryDump.findMany({
    where: { sessionId, trigger: 'injection' },
    select: { pid: true },
  });
  for (const d of done) pids.delete(d.pid);
  return [...pids];
}

/** Alvos que ja nao existiam quando o dump chegou: nao adianta insistir. */
const gone = new Map<string, Set<number>>();
/** Quando se olhou, por ambiente, se ha dump de fim de processo. */
const exitsAt = new Map<string, number>();

export async function watchTick(now = Date.now()): Promise<number> {
  if (!memdumpEnabled()) return 0;
  const sessions = await prisma.sandboxSession.findMany({
    where: {
      status: 'RUNNING',
      memoryDump: true,
      autoRun: 'DONE',
      autoRunAt: { gte: new Date(now - watchTiming.windowMs) },
      OR: [{ rebootStatus: null }, { rebootStatus: { not: 'REBOOTING' } }],
    },
    select: { id: true, entry: { select: { originalFilename: true } } },
  });
  const active = new Set(sessions.map((s) => s.id));
  for (const id of gone.keys()) if (!active.has(id)) gone.delete(id);
  for (const id of exitsAt.keys()) if (!active.has(id)) exitsAt.delete(id);
  let started = 0;
  for (const s of sessions) {
    // O Sysmon primeiro: e ele que diz de que processo e o dump.
    const news = await pollSysmon(s.id);
    if (now - (exitsAt.get(s.id) ?? 0) >= watchTiming.exitMs) {
      exitsAt.set(s.id, now);
      const n = await captureExits(s.id);
      started += n;
      if (n) log.info(`[memória] ambiente ${s.id}: ${n} dump(s) do fim do processo`);
    }
    if (!news) continue;
    const skip = gone.get(s.id) ?? new Set<number>();
    const pids = (await injectedPids(s.id, sampleFileName(s.entry))).filter((p) => !skip.has(p));
    if (!pids.length) continue;
    const r = await captureMemory(s.id, { pids, trigger: 'injection' });
    if (r.reason === 'busy') continue;
    gone.set(s.id, new Set([...skip, ...pids]));
    started += r.started;
    if (r.started) log.info(`[memória] ambiente ${s.id}: dump na injeção (${pids.join(', ')})`);
  }
  return started;
}

let ticking = false;
export function startWatch(): void {
  if (!sandboxEnabled) return;
  const timer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    void watchTick()
      .catch((err: unknown) => log.warn(`[memória] vigia: ${reason(err)}`))
      .finally(() => (ticking = false));
  }, watchTiming.tickMs);
  timer.unref();
}

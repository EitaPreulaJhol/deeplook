import { z } from 'zod';

import { env, sandboxEnabled } from '../env';
import { recordEvent } from './events';
import { log, reason } from './log';
import { prisma } from './prisma';
import { countActive, createSession, dispose, sandboxReady } from './sandbox';
import { templateExists } from './sandbox-control';
import { sampleOs } from './sandbox-linux';
import { readSetting, writeSetting } from './settings';

/**
 * Sandbox automatico: a amostra enviada entra numa fila e roda sozinha, uma de cada vez, para o
 * analista abrir a ficha com o comportamento pronto. Desligado de fabrica; o admin liga na tela e
 * escolhe os tipos. A fila fica no banco e sobrevive a um reinicio da API. Os ambientes dela contam
 * no SANDBOX_MAX_ACTIVE, mas so ocupam as vagas que o admin deu: o resto fica para os analistas.
 */

export const AutoSettings = z
  .object({
    enabled: z.boolean(),
    /** Quanto a amostra roda depois de aberta. */
    minutes: z.number().int().min(3).max(60),
    /** Ambientes automaticos ao mesmo tempo. */
    slots: z.number().int().min(1).max(20),
    programs: z.boolean(),
    scripts: z.boolean(),
    documents: z.boolean(),
    reboot: z.boolean(),
    /** Templates do Windows em que cada amostra roda; vazio = so o padrao. */
    profiles: z.array(z.string().regex(/^[a-z0-9][a-z0-9.-]*$/, 'perfil inválido')).max(5),
  })
  .strict();
export type AutoSettings = z.infer<typeof AutoSettings>;

const KEY = 'sandboxAuto';
const OPEN = ['REQUESTED', 'PROVISIONING', 'RUNNING', 'STOPPING'] as const satisfies string[];
const DEFAULTS: AutoSettings = {
  enabled: false,
  minutes: 5,
  slots: 1,
  programs: true,
  scripts: true,
  documents: false,
  reboot: false,
  profiles: [],
};

export async function autoSettings(): Promise<AutoSettings> {
  const saved = AutoSettings.partial().safeParse(await readSetting(KEY));
  return { ...DEFAULTS, ...(saved.success ? saved.data : {}) };
}

export async function saveAutoSettings(value: AutoSettings): Promise<void> {
  await writeSetting(KEY, value);
}

const PROGRAM = /\.(exe|scr|com|pif|dll|msi|cpl|jar)$/i;
const SCRIPT = /\.(sh|ps1|bat|cmd|vbs|vbe|js|jse|wsf|hta|lnk)$/i;
const DOCUMENT = /\.(docm?|docx|dotm|xlsm?|xlsx|xlsb|xltm|pptm?|pptx|rtf|one|pdf|chm)$/i;

/** O tipo da amostra para a fila; null = nao roda no Windows por si. */
export function autoKind(
  filename: string | null,
  detected: string | null | undefined,
): 'programs' | 'scripts' | 'documents' | null {
  const name = filename ?? '';
  // Um .js ou .txt que e um PE disfarcado conta como programa.
  if (detected === 'pe') return /\.(sys|drv|efi)$/i.test(name) ? null : 'programs';
  if (detected === 'apk' || /\.(apk|xapk|apks)$/i.test(name)) return 'programs';
  if (detected === 'elf') return /\.(so|o|a|ko)(\.\d+)*$/i.test(name) ? null : 'programs';
  if (SCRIPT.test(name)) return 'scripts';
  if (DOCUMENT.test(name)) return 'documents';
  // Um .exe que nao e PE nao roda; o .msi e o .jar tem o proprio formato.
  return PROGRAM.test(name) && /\.(msi|jar|com)$/i.test(name) ? 'programs' : null;
}

/** Poe a amostra na fila, se o admin ligou e o tipo entra. Nunca lanca (roda no envio). */
export async function enqueueAuto(
  entryId: string,
  filename: string,
  detected: string | null | undefined,
): Promise<void> {
  if (!sandboxEnabled) return;
  try {
    const settings = await autoSettings();
    const kind = autoKind(filename, detected);
    if (!settings.enabled || !kind || !settings[kind]) return;
    // Outros sistemas tem um template so, escolhido pela amostra.
    const windows = sampleOs(filename, detected) === 'windows';
    const profiles = windows && settings.profiles.length ? new Set(settings.profiles) : [''];
    await prisma.sandboxAutoJob.createMany({
      data: [...profiles].map((profile) => ({ entryId, profile })),
      skipDuplicates: true,
    });
  } catch (err) {
    log.warn(`[auto] amostra ${entryId} fora da fila: ${reason(err)}`);
  }
}

/** A posicao na fila (1 = a proxima); null se nao espera. */
export async function autoPosition(entryId: string): Promise<number | null> {
  const job = await prisma.sandboxAutoJob.findFirst({
    where: { entryId, status: 'PENDING' },
    orderBy: { createdAt: 'asc' },
  });
  if (!job) return null;
  return (
    1 +
    (await prisma.sandboxAutoJob.count({
      where: { status: 'PENDING', createdAt: { lt: job.createdAt } },
    }))
  );
}

export const autoPending = (): Promise<number> =>
  prisma.sandboxAutoJob.count({ where: { status: 'PENDING' } });

const finish = (
  id: string,
  status: 'STARTED' | 'SKIPPED',
  data: { reason?: string; sessionId?: string },
) =>
  prisma.sandboxAutoJob.update({
    where: { id },
    data: { status, finishedAt: new Date(), ...data },
  });

/** Uma rodada: abre o proximo da fila, se houver vaga. */
export async function autoTick(): Promise<void> {
  await endFailed();
  if (!sandboxReady()) return;
  const settings = await autoSettings();
  if (!settings.enabled) return;
  for (;;) {
    const [mine, active] = await Promise.all([
      prisma.sandboxSession.count({
        where: { auto: true, status: { in: OPEN } },
      }),
      countActive(),
    ]);
    if (mine >= settings.slots || active.total >= env.SANDBOX_MAX_ACTIVE) return;
    const job = await prisma.sandboxAutoJob.findFirst({
      where: {
        status: 'PENDING',
        // Uma amostra roda num ambiente de cada vez: a do outro template espera o primeiro fechar.
        entry: { sandboxSessions: { none: { status: { in: OPEN } } } },
      },
      orderBy: { createdAt: 'asc' },
      include: { entry: true },
    });
    if (!job) return;
    // Runner fora do ar ou sem template: a fila espera, em vez de falhar inteira.
    if (!(await templateExists(env.SANDBOX_TEMPLATE_VMID).catch(() => false))) return;
    const { entry } = job;
    if (entry.deletedAt) {
      await finish(job.id, 'SKIPPED', { reason: 'a amostra foi para a lixeira' });
      continue;
    }
    // O mesmo arquivo, enviado de novo: a execucao que ja existe serve.
    const before =
      entry.sha256 &&
      (await prisma.sandboxSession.findFirst({
        where: {
          autoRun: 'DONE',
          entry: { sha256: entry.sha256, deletedAt: null },
          ...(job.profile && { profile: job.profile }),
        },
        select: { id: true },
      }));
    if (before) {
      await finish(job.id, 'SKIPPED', {
        reason: 'o mesmo arquivo já foi executado',
        sessionId: before.id,
      });
      continue;
    }
    const result = await createSession(entry, entry.ownerId, {
      auto: true,
      autoRun: true,
      memoryDump: true,
      interact: true,
      reboot: settings.reboot,
      ...(job.profile && { profile: job.profile }),
    });
    if (!result.ok) {
      await finish(job.id, 'SKIPPED', { reason: result.error.slice(0, 300) });
      continue;
    }
    await finish(job.id, 'STARTED', { sessionId: result.session.id });
    await recordEvent(prisma, {
      entryId: entry.id,
      actorId: null,
      type: 'SANDBOX_OPENED',
      detail: 'automático',
    });
    log.info(`[auto] amostra ${entry.id}: ambiente ${result.session.id}`);
  }
}

/** Um ambiente automatico em que a amostra nao abriu nao tem o que esperar: libera a vaga. */
async function endFailed(): Promise<void> {
  const dead = await prisma.sandboxSession.findMany({
    where: { auto: true, status: 'RUNNING', autoRun: 'FAILED' },
    select: { id: true, entryId: true, autoRunError: true },
  });
  for (const s of dead) {
    await dispose(s.id);
    await recordEvent(prisma, {
      entryId: s.entryId,
      actorId: null,
      type: 'SANDBOX_CLOSED',
      detail: s.autoRunError,
    });
  }
}

/** O fim de um ambiente automatico, contado de quando a amostra abriu. */
export async function autoDeadline(rebooting: boolean): Promise<Date> {
  const { minutes } = await autoSettings();
  // Com reinicio, o tempo vale de novo depois dele.
  const extra = rebooting ? env.SANDBOX_REBOOT_DELAY_S / 60 + minutes + 3 : 0;
  return new Date(Date.now() + (minutes + extra) * 60_000);
}

let ticking = false;
export function startAuto(): void {
  if (!sandboxEnabled) return;
  const timer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    void autoTick()
      .catch((err: unknown) => log.warn(`[auto] ${reason(err)}`))
      .finally(() => (ticking = false));
  }, 10_000);
  timer.unref();
}

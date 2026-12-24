import { sandboxEnabled } from '../env';
import { log, reason } from './log';
import { prisma } from './prisma';
import { androidBootCommand, androidRebootCommand } from './sandbox-android';
import { collectArtifacts, guestRun } from './sandbox-artifacts';
import { startInteraction } from './sandbox-interact';
import { linuxBootCommand, linuxRebootCommand } from './sandbox-linux';
import { powershell } from './sandbox-memdump';
import { BOOT_TRACE, enableScripts } from './sandbox-scripts';

/**
 * Reinicio do Windows durante a analise: o que a amostra deixou para rodar depois (Run, tarefa,
 * servico, pasta Inicializar) so aparece quando alguem religa a maquina. O reinicio e do Windows, nao
 * do QEMU: a rede, a captura e o disco seguem os mesmos. A arvore da amostra ja reconhece o que voltou
 * por arquivo gravado, tarefa ou servico (sample-tree.ts).
 */

export const rebootTiming = {
  tickMs: 10_000,
  /** Quanto esperar o Windows voltar e o usuario entrar. */
  waitMs: 10 * 60_000,
};

/** Um rastreamento do AMSI que o Windows comeca sozinho no boot, antes do logon. */
const autologger = () => [
  'try {',
  `  New-AutologgerConfig -Name '${BOOT_TRACE}' -Guid ('{' + [guid]::NewGuid() + '}') -LocalFilePath 'C:\\Windows\\Temp\\${BOOT_TRACE}.etl' -Start Enabled -ErrorAction Stop | Out-Null`,
  `  Add-EtwTraceProvider -AutologgerName '${BOOT_TRACE}' -Guid '{2A576B87-09A7-520E-C21A-4942F0271D67}' -Level 0xff -MatchAnyKeyword 0xffffffffffffffff -ErrorAction Stop | Out-Null`,
  '} catch {}',
];

const BOOT_TIME =
  "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')";

/** Reinicia em 3 s, para a resposta sair antes. Responde REBOOT_OK|<hora do boot atual>. */
export function rebootCommand(): string[] {
  return powershell(
    [
      '# WIN_UPDATE_REBOOT',
      ...autologger(),
      `$boot = ${BOOT_TIME}`,
      '& shutdown.exe /r /f /t 3 2>&1 | Out-Null',
      "if ($LASTEXITCODE -eq 0) { 'REBOOT_OK|' + $boot } else { 'REBOOT_FAILED|' + $LASTEXITCODE }",
    ].join('\n'),
  );
}

/** BOOT|<hora do boot>|<usuario logado>. O rastreamento do boot e de uma vez so. */
export function bootCommand(): string[] {
  return powershell(
    [
      '# WIN_UPDATE_BOOT',
      `$boot = ${BOOT_TIME}`,
      '$user = (Get-CimInstance Win32_ComputerSystem).UserName',
      `if ($user) { try { Remove-AutologgerConfig -Name '${BOOT_TRACE}' -ErrorAction Stop } catch {} }`,
      "'BOOT|' + $boot + '|' + $user",
    ].join('\n'),
  );
}

async function fail(id: string, error: string): Promise<void> {
  log.warn(`[reinicio] ambiente ${id}: ${error}`);
  await prisma.sandboxSession.update({
    where: { id },
    data: { rebootStatus: 'FAILED', rebootDueAt: null },
  });
}

/** Reinicia agora. Antes, uma coleta: o log do Sysmon do template e limpo a cada boot. */
export async function rebootGuest(id: string): Promise<boolean> {
  // Uma vez so: quem marca reinicia.
  const claimed = await prisma.sandboxSession.updateMany({
    where: {
      id,
      status: 'RUNNING',
      OR: [{ rebootStatus: null }, { rebootStatus: { not: 'REBOOTING' } }],
    },
    data: { rebootStatus: 'REBOOTING', rebootAt: new Date(), rebootDueAt: null, rebootBoot: null },
  });
  if (!claimed.count) return false;
  const s = await prisma.sandboxSession.findUniqueOrThrow({
    where: { id },
    select: { node: true, vmid: true, os: true },
  });
  if (!s.vmid) return false;
  await collectArtifacts(id, { force: true }).catch(() => undefined);
  try {
    const out = await guestRun(
      s.node,
      s.vmid,
      s.os === 'linux'
        ? linuxRebootCommand()
        : s.os === 'android'
          ? androidRebootCommand()
          : rebootCommand(),
      'o reinício da VM',
      {
        retryStart: false,
      },
    );
    const boot = /REBOOT_OK\|(\S+)/.exec(out)?.[1];
    if (!boot) throw new Error('a VM não aceitou o reinício');
    await prisma.sandboxSession.update({
      where: { id },
      data: { rebootAt: new Date(), rebootBoot: boot },
    });
    log.info(`[reinicio] ambiente ${id}: a VM reiniciando`);
    return true;
  } catch (err) {
    await fail(id, reason(err));
    return false;
  }
}

/** Confere se o Windows voltou, com o usuario na sessao, e religa o que o boot desligou. */
async function check(
  s: {
    id: string;
    node: string;
    vmid: number | null;
    rebootAt: Date | null;
    rebootBoot: string | null;
    interact: boolean;
    os: string;
    expiresAt: Date;
  },
  now: number,
): Promise<void> {
  if (!s.vmid || !s.rebootBoot) return;
  const out = await guestRun(
    s.node,
    s.vmid,
    s.os === 'linux'
      ? linuxBootCommand()
      : s.os === 'android'
        ? androidBootCommand()
        : bootCommand(),
    'a conferência do boot',
    {
      waitMs: 15_000,
    },
  ).catch(() => '');
  const m = /BOOT\|([^|\s]+)\|([^\r\n]*)/.exec(out);
  // A mesma hora de boot: ainda desligando. Sem usuario: ainda entrando.
  if (!m || Math.abs(Date.parse(m[1]) - Date.parse(s.rebootBoot)) < 5000 || !m[2].trim()) {
    if (now - (s.rebootAt?.getTime() ?? now) > rebootTiming.waitMs) {
      await fail(s.id, 'a VM não voltou a tempo');
    }
    return;
  }
  if (s.os === 'windows') await enableScripts(s);
  await prisma.sandboxSession.update({ where: { id: s.id }, data: { rebootStatus: 'DONE' } });
  if (s.interact && s.os === 'windows') await startInteraction(s, s.expiresAt);
  log.info(`[reinicio] ambiente ${s.id}: a VM de volta`);
}

/** Uma rodada: os reinicios marcados e os que esperam o Windows voltar. */
export async function rebootTick(now = Date.now()): Promise<void> {
  const due = await prisma.sandboxSession.findMany({
    where: {
      status: 'RUNNING',
      rebootDueAt: { lte: new Date(now) },
      // Depois do dump e dos arquivos: o reinicio mata os processos e pode apagar os temporarios.
      memoryDumpAt: null,
      droppedFilesAt: null,
      memoryDumps: { none: { status: 'CAPTURING' } },
    },
    select: { id: true },
  });
  for (const s of due) await rebootGuest(s.id);
  const waiting = await prisma.sandboxSession.findMany({
    where: { status: 'RUNNING', rebootStatus: 'REBOOTING', rebootBoot: { not: null } },
    select: {
      id: true,
      node: true,
      vmid: true,
      rebootAt: true,
      rebootBoot: true,
      interact: true,
      os: true,
      expiresAt: true,
    },
  });
  for (const s of waiting) await check(s, now);
}

let ticking = false;
export function startReboot(): void {
  if (!sandboxEnabled) return;
  // A API caiu entre pedir e saber a hora do boot: nao ha o que conferir.
  void prisma.sandboxSession
    .updateMany({
      where: { rebootStatus: 'REBOOTING', rebootBoot: null },
      data: { rebootStatus: 'FAILED' },
    })
    .catch(() => undefined);
  const timer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    void rebootTick()
      .catch((err: unknown) => log.warn(`[reinicio] ${reason(err)}`))
      .finally(() => (ticking = false));
  }, rebootTiming.tickMs);
  timer.unref();
}

import { env, sandboxEnabled } from '../env';
import { log, reason } from './log';
import { prisma } from './prisma';
import { prepareAndroid, trustAndroidCa } from './sandbox-android';
import { guestIsWindows, guestRun } from './sandbox-artifacts';
import { runnerNetworkFile, runnerNetworkModes } from './sandbox-control';
import { type GuestOs, guestOs, linuxCaCommand } from './sandbox-linux';
import { powershell } from './sandbox-memdump';
import { enableScripts } from './sandbox-scripts';

/**
 * Modos de rede do ambiente (docs/sandbox):
 *   isolated  sem saida e sem resposta (a rede do proprio QEMU);
 *   fake      internet simulada: DNS, HTTP(S), e-mail e FTP respondem, e nada sai do servidor;
 *   internet  saida real por um proxy, so quando o admin a liga no runner.
 * Quem faz os dois ultimos e o gateway do runner. Aqui ficam a escolha do modo e a instalacao, na
 * VM, da CA que o gateway usa para abrir o TLS.
 */

export type NetworkMode = 'isolated' | 'fake' | 'internet';

/** Os modos que o runner oferece e o que vale sem escolha. */
export async function networkOptions(): Promise<{ modes: NetworkMode[]; default: NetworkMode }> {
  const modes = sandboxEnabled ? await runnerNetworkModes() : (['isolated'] as NetworkMode[]);
  return { modes, default: modes.includes(env.SANDBOX_NETWORK) ? env.SANDBOX_NETWORK : 'isolated' };
}

/** Poe a CA entre as raizes confiaveis da maquina, sem gravar arquivo na VM. */
export function installCaCommand(der: string): string[] {
  return powershell(
    [
      '# WIN_UPDATE_ROOTS',
      '$ErrorActionPreference = "Stop"',
      `$c = New-Object Security.Cryptography.X509Certificates.X509Certificate2(,[Convert]::FromBase64String('${der}'))`,
      "$s = New-Object Security.Cryptography.X509Certificates.X509Store('Root', 'LocalMachine')",
      "$s.Open('ReadWrite')",
      '$s.Add($c)',
      '$s.Close()',
      "'CA_OK'",
    ].join('\n'),
  );
}

type Vm = { id: string; node: string; vmid: number | null };

/**
 * Instala a CA. Uma falha nao impede a execucao: quem nao confere o certificado e aberto mesmo
 * assim, e o motivo aparece na tela.
 */
export async function installCa(s: Vm, os: GuestOs = 'windows'): Promise<void> {
  if (!s.vmid) return;
  let error: string | null = null;
  try {
    const pem = (await runnerNetworkFile(s.vmid, 'ca'))?.toString('utf8') ?? '';
    const der = pem.replace(/-----[^-]+-----|\s/g, '');
    if (!/^[A-Za-z0-9+/=]{200,}$/.test(der)) throw new Error('o runner não entregou a CA da rede');
    const out =
      os === 'android'
        ? await trustAndroidCa(s.node, s.vmid, pem)
        : await guestRun(
            s.node,
            s.vmid,
            os === 'linux' ? linuxCaCommand(pem) : installCaCommand(der),
            'a instalação da CA do sandbox',
          );
    if (!out.includes('CA_OK')) throw new Error('a VM não confirmou a instalação da CA');
  } catch (err) {
    error = reason(err).slice(0, 300);
    log.warn(`[rede] CA do ambiente ${s.id} não instalada: ${error}`);
  }
  await prisma.sandboxSession.update({
    where: { id: s.id },
    data: { tlsCaAt: new Date(), tlsCaError: error },
  });
}

const TICK_MS = 10_000;

/**
 * Os ambientes sem execucao automatica: a CA (e o registro dos scripts) entra assim que o agente responde, para quem vai rodar
 * a amostra a mao. Na execucao automatica, ela e instalada logo antes da amostra (sandbox-autorun).
 */
export async function networkTick(): Promise<void> {
  const waiting = await prisma.sandboxSession.findMany({
    where: {
      status: 'RUNNING',
      AND: [
        {
          OR: [
            { tlsInspect: true, tlsCaAt: null },
            ...(env.SANDBOX_SCRIPTS === 'true' ? [{ os: 'windows', scriptsAt: null }] : []),
          ],
        },
        { OR: [{ autoRun: null }, { autoRun: { in: ['DONE', 'FAILED'] } }] },
        { OR: [{ rebootStatus: null }, { rebootStatus: { not: 'REBOOTING' } }] },
      ],
    },
    select: {
      id: true,
      node: true,
      vmid: true,
      os: true,
      locale: true,
      tlsInspect: true,
      tlsCaAt: true,
      scriptsAt: true,
    },
  });
  for (const s of waiting) {
    if (!s.vmid) continue;
    // Ainda dando boot: tenta na proxima.
    const windows = await guestIsWindows(s.node, s.vmid).catch(() => null);
    if (windows === null) continue;
    if (s.os === 'android') await prepareAndroid(s.node, s.vmid, s.locale);
    if (s.tlsInspect && !s.tlsCaAt) await installCa(s, guestOs(s.os));
    if (windows && !s.scriptsAt) await enableScripts(s);
  }
}

let ticking = false;
export function startNetwork(): void {
  if (!sandboxEnabled) return;
  const timer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    void networkTick()
      .catch((err: unknown) => log.warn(`[rede] ${reason(err)}`))
      .finally(() => (ticking = false));
  }, TICK_MS);
  timer.unref();
}

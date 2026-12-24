import { env, sandboxEnabled } from '../env';
import { MONITOR_DIR, MONITOR_FILES } from './api-monitor';
import { recordEvent } from './events';
import { log, reason } from './log';
import type { PeInfo } from './pe-analysis';
import { prisma } from './prisma';
import { openedUrl } from './sample-tree';
import { sampleFileName } from './sandbox';
import { androidAutoRunCommand, androidProbeCommand, prepareAndroid } from './sandbox-android';
import { agentBusy, collectArtifacts, guestIsWindows, guestRun } from './sandbox-artifacts';
import { autoDeadline } from './sandbox-auto';
import { startInteraction } from './sandbox-interact';
import { guestOs, linuxAutoRunCommand, linuxProbeCommand } from './sandbox-linux';
import { windowsLocaleLines, windowsZoneLines } from './sandbox-locale';
import { exitDumpLines, memdumpEnabled } from './sandbox-memdump';
import { installCa } from './sandbox-network';
import { enableScripts } from './sandbox-scripts';

/**
 * Execucao automatica da amostra no ambiente isolado. Pedida pelo analista ao abrir o ambiente
 * (uma caixa no painel): depois do boot, com o qemu-guest-agent respondendo e o Sysmon no ar, o
 * DeepLook roda a amostra NA SESSAO DO USUARIO LOGADO da VM, para ela aparecer no console e nos
 * prints, como quando o analista a roda a mao. Agiliza a analise rapida: abrir, esperar, ler.
 *
 * O agente executa como SYSTEM, na sessao 0 (sem tela). Dali, uma tarefa agendada interativa
 * (LogonType Interactive, sem senha) leva a execucao para a sessao do usuario do console; e o
 * mesmo caminho validado contra o runner real (scripts/sandbox-real-check.mjs). A amostra e
 * copiada do CD para o Downloads do usuario, o CD e ejetado e o arquivo e aberto pela associacao do
 * Windows (o .ps1 pelo PowerShell e o .msi pelo msiexec: o padrao seria abrir num editor; a .dll
 * pelo rundll32). Sem
 * usuario logado, o pedido falha: a amostra nunca roda como SYSTEM/sessao 0.
 *
 * No Linux (lib/sandbox-linux.ts), o agente monta o CD e abre a amostra como root, por uma unidade do
 * systemd. Sem o Sysmon no template, roda depois de uma espera, e a tela avisa.
 */

/** Tempos da execucao automatica; os testes os encurtam. */
export const autoRunTiming = {
  /** De quanto em quanto tempo conferir os ambientes que esperam. */
  tickMs: 10_000,
  /** Quanto esperar o Sysmon aparecer depois que o agente responde (a tarefa do template). */
  sysmonWaitMs: 3 * 60_000,
  /** Quanto esperar o agente responder depois de ligar a VM (o boot do Windows). */
  agentWaitMs: 10 * 60_000,
};

const SYSMON_CHANNEL = 'Microsoft-Windows-Sysmon/Operational';
/** "Host de Console do Windows" nas opcoes de terminal padrao (DelegationConsole/Terminal). */
export const CONHOST = '{B23D10C0-E52E-411E-9D5B-C09FDF709C7D}';

/** PowerShell em Base64 (UTF-16LE), como o -EncodedCommand pede: sem aspas a escapar. */
const encode = (script: string) => Buffer.from(script, 'utf16le').toString('base64');
const psQuote = (text: string) => `'${text.replace(/'/g, "''")}'`;

function powershell(script: string): string[] {
  return [
    'powershell.exe',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-EncodedCommand',
    encode(script),
  ];
}

/** O canal do Sysmon existe? (o marcador identifica o comando no runner simulado). */
export function sysmonProbeCommand(): string[] {
  return powershell(
    [
      '# WIN_UPDATE_SYSMON_PROBE',
      `if (Get-WinEvent -ListLog ${psQuote(SYSMON_CHANNEL)} -ErrorAction SilentlyContinue) { 'SYSMON_OK' } else { 'SYSMON_AUSENTE' }`,
    ].join('\n'),
  );
}

/** Como abrir a amostra, alem do padrao da extensao. */
export interface LaunchHow {
  /** Argumentos da linha de comando. */
  args?: string | null;
  /** Funcao exportada que o rundll32 chama (nome ou #ordinal). */
  dllExport?: string | null;
  /** Extensao a acrescentar (".exe"): o Windows nao abre um programa chamado so pelo hash. */
  extension?: string | null;
  /** Abrir com o monitor de API (lib/api-monitor.ts), que veio no CD. */
  monitor?: boolean;
  /** Um link, aberto no navegador, em vez de um arquivo do CD. */
  url?: string | null;
  /** O navegador do link; sem escolha, o primeiro instalado. */
  browser?: string | null;
  /** Idioma e pais (lib/sandbox-locale.ts). */
  locale?: string | null;
  /** Pede ao Windows o dump da amostra quando ela terminar (lib/sandbox-memdump.ts). */
  exitDump?: boolean;
}

export const BROWSERS = ['edge', 'chrome', 'firefox', 'ie'] as const;
const BROWSER_EXE: Record<string, string> = {
  edge: 'msedge.exe',
  chrome: 'chrome.exe',
  firefox: 'firefox.exe',
  ie: 'iexplore.exe',
};

/** Abre o link na sessao do usuario. Sai com 4 se o navegador pedido nao esta instalado. */
function urlScript(url: string, how: LaunchHow): string {
  const chosen = how.browser ? BROWSER_EXE[how.browser] : null;
  const names = chosen ? [chosen] : Object.values(BROWSER_EXE);
  return [
    '# WIN_UPDATE_OPEN',
    ...windowsLocaleLines(how.locale),
    `$url = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(url, 'utf8').toString('base64')}'))`,
    '$exe = $null',
    `foreach ($n in ${names.map((n) => `'${n}'`).join(', ')}) {`,
    '  $p = (Get-ItemProperty -LiteralPath "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\$n" -ErrorAction SilentlyContinue).\'(default)\'',
    "  if ($p) { $p = [Environment]::ExpandEnvironmentVariables($p).Trim('\"') }",
    '  if ($p -and (Test-Path -LiteralPath $p)) { $exe = $p; break }',
    '}',
    ...(chosen ? ['if (-not $exe) { exit 4 }'] : []),
    // Sem as telas de boas-vindas, que esconderiam a pagina.
    "$first = ''",
    "if ($exe -match 'msedge|chrome') { $first = '--no-first-run --no-default-browser-check --start-maximized ' }",
    `if ($exe) { Start-Process -FilePath $exe -ArgumentList ($first + '"' + $url + '"') } else { Start-Process $url }`,
  ].join('\n');
}

/** O Edge abre sem a apresentacao, a sincronizacao e o convite para ser o padrao. */
const EDGE_POLICY =
  "try { $k = 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Edge'; New-Item -Path $k -Force | Out-Null; foreach ($n in 'HideFirstRunExperience', 'BrowserSignin') { Set-ItemProperty -Path $k -Name $n -Type DWord -Value ([int]($n -eq 'HideFirstRunExperience')) } } catch {}";

/**
 * O Defender apagaria a amostra antes de ela rodar. O template ja o desliga, mas ele volta sozinho (visto
 * num Windows 10 de verdade): de novo aqui, na VM descartavel.
 */
const DEFENDER_OFF =
  "try { $d = 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows Defender\\Real-Time Protection'; New-Item -Path $d -Force | Out-Null; foreach ($n in 'DisableRealtimeMonitoring', 'DisableBehaviorMonitoring', 'DisableOnAccessProtection', 'DisableIOAVProtection') { Set-ItemProperty -Path $d -Name $n -Type DWord -Value 1 }; Set-MpPreference -DisableRealtimeMonitoring $true -MAPSReporting Disabled -SubmitSamplesConsent NeverSend } catch {}";

/** Sem funcao escolhida, a primeira da DLL; carregar a DLL ja roda o DllMain. */
const DLL_DEFAULT_EXPORT = '#1';

/**
 * O que roda na sessao do usuario: acha a amostra no CD, copia para o Downloads do perfil,
 * ajusta os timestamps, ejeta a midia e abre o arquivo. Sai com 3 se a amostra nao estiver no CD.
 */
export function launcherScript(fileName: string, how: LaunchHow = {}): string {
  if (how.url) return urlScript(how.url, how);
  // Em Base64: o PowerShell aceita tambem as aspas tipograficas como fim de texto.
  const text = (value: string) =>
    `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value, 'utf8').toString('base64')}'))`;
  const args = how.args?.trim();
  const target = `${fileName}${how.extension ?? ''}`;
  const dll = how.dllExport?.trim() || (/\.dll$/i.test(target) ? DLL_DEFAULT_EXPORT : '');
  const quoted = `'"' + $dst + '"'`;
  const tail = args ? " + ' ' + $extra" : '';
  const open = dll
    ? [
        `$export = ${text(dll)}`,
        `Start-Process rundll32.exe -WorkingDirectory $dir -ArgumentList (${quoted} + ',' + $export${tail})`,
      ]
    : [
        'switch ([IO.Path]::GetExtension($dst).ToLower()) {',
        `  '.ps1' { Start-Process powershell.exe -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File ' + ${quoted}${tail}) }`,
        `  '.msi' { Start-Process msiexec.exe -ArgumentList ('/i ' + ${quoted}${tail}) }`,
        // O explorer nao repassa argumentos: com eles, o arquivo e aberto direto, pela associacao.
        args
          ? '  default { Start-Process -FilePath $dst -WorkingDirectory $dir -ArgumentList $extra }'
          : `  default { Start-Process -FilePath 'explorer.exe' -ArgumentList (${quoted}) }`,
        '}',
      ];
  // Pelo lancador do monitor: ele abre o programa suspenso, poe a DLL e solta. Os tipos que outro
  // programa abre levam o programa junto; os demais (documentos, MSI) abrem como sempre.
  const watched = how.monitor
    ? [
        `$q = ${quoted}`,
        `$mon = '${MONITOR_DIR}'`,
        'New-Item -ItemType Directory -Force -Path $mon | Out-Null',
        `foreach ($m in ${MONITOR_FILES.map((f) => `'${f}'`).join(', ')}) { Copy-Item -LiteralPath (Join-Path $root $m) -Destination $mon -Force }`,
      ]
    : [];
  const command = dll
    ? `'rundll32.exe ' + $q + ',' + $export${tail}`
    : [
        'switch -Regex ([IO.Path]::GetExtension($dst)) {',
        `  '^\\.(exe|scr|com|pif)$' { $q${tail}; break }`,
        `  '^\\.ps1$' { 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File ' + $q${tail}; break }`,
        `  '^\\.(js|jse|vbs|vbe|wsf)$' { 'wscript.exe ' + $q${tail}; break }`,
        `  '^\\.(bat|cmd)$' { 'cmd.exe /c ' + $q${tail}; break }`,
        `  '^\\.hta$' { 'mshta.exe ' + $q${tail}; break }`,
        '}',
      ].join('\n');
  const run = how.monitor
    ? [
        `$cmd = ${command}`,
        'if ($cmd -and (Test-Path -LiteralPath (Join-Path $mon $m))) {',
        "  Start-Process -FilePath (Join-Path $mon 'wcm64.exe') -WorkingDirectory $dir -ArgumentList $cmd",
        '} else {',
        ...open.filter((l) => !l.startsWith('$export')),
        '}',
      ]
    : open;
  return [
    '# WIN_UPDATE_OPEN',
    `$name = ${psQuote(fileName)}`,
    '$src = Get-PSDrive -PSProvider FileSystem | ForEach-Object { Join-Path $_.Root $name } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1',
    'if (-not $src) { exit 3 }',
    "$dir = Join-Path $env:USERPROFILE 'Downloads'",
    'New-Item -ItemType Directory -Force -Path $dir | Out-Null',
    how.extension
      ? `$dst = Join-Path $dir ($name + '${how.extension}')`
      : '$dst = Join-Path $dir $name',
    'Copy-Item -LiteralPath $src -Destination $dst -Force',
    '$when = (Get-Date).AddDays(-2)',
    '(Get-Item -LiteralPath $dst).CreationTime = $when',
    '(Get-Item -LiteralPath $dst).LastWriteTime = $when',
    '$root = [IO.Path]::GetPathRoot($src)',
    ...watched,
    "try { (New-Object -ComObject Shell.Application).Namespace(17).ParseName($root).InvokeVerb('Eject') } catch {}",
    ...windowsLocaleLines(how.locale),
    ...(args ? [`$extra = ${text(args)}`] : []),
    ...(how.monitor && dll ? [`$export = ${text(dll)}`] : []),
    ...run,
  ].join('\n');
}

/**
 * O comando do agente (como SYSTEM): registra uma tarefa interativa para o usuario do console,
 * dispara, espera o lancador terminar (ele so copia e abre; a amostra segue rodando) e apaga a
 * tarefa. Responde AUTORUN_OK|<usuario>, AUTORUN_SEM_AMOSTRA ou AUTORUN_FALHOU|<codigo>.
 */
export function autoRunCommand(fileName: string, how: LaunchHow = {}): string[] {
  const launcher = encode(launcherScript(fileName, how));
  const args = `-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand ${launcher}`;
  return powershell(
    [
      '# WIN_UPDATE_AUTORUN',
      ...(how.url
        ? []
        : [
            `$name = ${psQuote(fileName)}`,
            '$found = Get-PSDrive -PSProvider FileSystem | ForEach-Object { Join-Path $_.Root $name } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1',
            "if (-not $found) { 'AUTORUN_SEM_AMOSTRA'; exit 0 }",
          ]),
      DEFENDER_OFF,
      ...windowsZoneLines(how.locale),
      ...(how.exitDump && !how.url ? exitDumpLines(fileName + (how.extension ?? '')) : []),
      ...(how.url ? [EDGE_POLICY] : []),
      '$user = (Get-CimInstance Win32_ComputerSystem).UserName',
      'if (-not $user) {',
      "  'AUTORUN_SEM_USUARIO'; exit 0",
      '}',
      // Console classico (conhost) para o usuario, so nesta VM descartavel: no Windows 11 o console
      // de um programa vai para o Windows Terminal ("terminal padrao"), e a entrega logo depois da
      // do lancador as vezes se perde. A amostra ficava parada antes da primeira instrucao, sem
      // nada no Sysmon (visto no teste contra o Windows real). Melhor esforco: falhando, segue.
      'try {',
      '  $sid = ([Security.Principal.NTAccount]$user).Translate([Security.Principal.SecurityIdentifier]).Value',
      `  $console = "Registry::HKEY_USERS\\$sid\\Console\\%%Startup"`,
      '  New-Item -Path $console -Force | Out-Null',
      `  foreach ($n in 'DelegationConsole', 'DelegationTerminal') { Set-ItemProperty -Path $console -Name $n -Value '${CONHOST}' }`,
      '} catch {}',
      "$task = 'WindowsUpdate-' + (Get-Random -Minimum 10000 -Maximum 99999)",
      `$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ${psQuote(args)}`,
      '$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited',
      'Register-ScheduledTask -TaskName $task -Action $action -Principal $principal -Force | Out-Null',
      'Start-ScheduledTask -TaskName $task',
      'Start-Sleep -Seconds 2',
      "for ($i = 0; $i -lt 10 -and (Get-ScheduledTask -TaskName $task).State -eq 'Running'; $i++) { Start-Sleep -Seconds 1 }",
      '$code = (Get-ScheduledTaskInfo -TaskName $task).LastTaskResult',
      'Unregister-ScheduledTask -TaskName $task -Confirm:$false',
      "if ($code -ne 0) { 'AUTORUN_FALHOU|' + $code; exit 0 }",
      "'AUTORUN_OK|' + $user",
    ].join('\n'),
  );
}

/**
 * A extensao que falta a um programa do Windows enviado sem ela (o nome costuma ser o hash). Null se
 * o nome ja tem uma, mesmo errada: o arquivo abre como abriria na maquina da vitima.
 */
export async function missingExtension(entryId: string): Promise<string | null> {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: { originalFilename: true, staticInfo: true },
  });
  const info = entry?.staticInfo as {
    detectedType?: { id: string } | null;
    pe?: PeInfo | null;
  } | null;
  if (info?.detectedType?.id !== 'pe') return null;
  if (/\.[a-z][a-z0-9_]{0,9}$/i.test(entry?.originalFilename ?? '')) return null;
  return info.pe?.isDll ? '.dll' : '.exe';
}

type Waiting = {
  id: string;
  entryId: string;
  analystId: string;
  node: string;
  vmid: number | null;
  startedAt: Date | null;
  createdAt: Date;
  memoryDump: boolean;
  autoRunArgs: string | null;
  autoRunExport: string | null;
  tlsInspect: boolean;
  tlsCaAt: Date | null;
  scriptsAt: Date | null;
  interact: boolean;
  reboot: boolean;
  auto: boolean;
  apiMonitor: boolean;
  expiresAt: Date;
  os: string;
  locale: string | null;
  browser: string | null;
  entry: { originalFilename: string | null; url: string | null };
};

/** Quando o agente respondeu pela primeira vez, por ambiente (conta a espera do Sysmon). */
const agentSince = new Map<string, number>();

async function fail(s: Waiting, error: string): Promise<void> {
  agentSince.delete(s.id);
  await prisma.sandboxSession.update({
    where: { id: s.id },
    data: { autoRun: 'FAILED', autoRunError: error.slice(0, 300), autoRunAt: new Date() },
  });
  log.warn(`[sandbox] execução automática do ambiente ${s.id} falhou: ${error}`);
}

/** Um ambiente esperando: confere o agente e o Sysmon e, quando der, roda a amostra. */
async function step(s: Waiting, now: number): Promise<void> {
  if (!s.vmid) return;
  const since = (s.startedAt ?? s.createdAt).getTime();

  let windows: boolean;
  try {
    windows = await guestIsWindows(s.node, s.vmid);
  } catch {
    // Ainda dando boot (ou o agente nao esta no template): espera ate o limite.
    if (now - since > autoRunTiming.agentWaitMs) {
      await fail(s, 'o agente da VM não respondeu a tempo; a amostra não foi executada');
    }
    return;
  }
  if (!agentSince.has(s.id)) agentSince.set(s.id, now);

  const os = windows ? 'windows' : guestOs(s.os);
  if (os === 'android') await prepareAndroid(s.node, s.vmid, s.locale);
  const probe = await guestRun(
    s.node,
    s.vmid,
    windows ? sysmonProbeCommand() : os === 'android' ? androidProbeCommand() : linuxProbeCommand(),
    'a conferência do Sysmon',
  )
    .then((out) => out.trim())
    .catch(() => '');
  const sysmon = probe.includes('SYSMON_OK');
  if (!sysmon && now - agentSince.get(s.id)! < autoRunTiming.sysmonWaitMs) return;

  // A CA que abre o TLS, antes da amostra (lib/sandbox-network.ts). A falha nao impede a execucao.
  if (s.tlsInspect && !s.tlsCaAt) {
    await installCa({ id: s.id, node: s.node, vmid: s.vmid }, os);
  }

  // O registro dos scripts, tambem antes (lib/sandbox-scripts.ts).
  if (windows && !s.scriptsAt) await enableScripts(s);

  // A lista de processos de referencia sai antes da amostra: "processos que surgiram" compara com
  // a primeira lista, e uma primeira lista tirada depois da amostra (a coleta periodica so roda a
  // cada SANDBOX_ARTIFACT_INTERVAL_S) a escondia inteira (visto no teste contra o runner real).
  const baseline = await prisma.sandboxArtifact.count({
    where: { sessionId: s.id, kind: 'PROCESSES' },
  });
  if (!baseline && !(await collectArtifacts(s.id)).processes) return;

  // Uma vez so: quem marca RUNNING executa.
  const claimed = await prisma.sandboxSession.updateMany({
    where: { id: s.id, autoRun: 'PENDING', status: 'RUNNING' },
    data: { autoRun: 'RUNNING' },
  });
  if (!claimed.count) return;
  agentSince.delete(s.id);

  let out: string;
  try {
    out = await guestRun(
      s.node,
      s.vmid,
      windows
        ? autoRunCommand(sampleFileName(s.entry), {
            args: s.autoRunArgs,
            dllExport: s.autoRunExport,
            extension: await missingExtension(s.entryId),
            monitor: s.apiMonitor,
            url: s.entry.url && openedUrl(s.entry.url),
            browser: s.browser,
            locale: s.locale,
            exitDump: s.memoryDump && memdumpEnabled(),
          })
        : os === 'android'
          ? androidAutoRunCommand(sampleFileName(s.entry), {
              hooks: s.apiMonitor,
              interactMinutes: s.interact
                ? Math.max(1, Math.round((s.expiresAt.getTime() - Date.now()) / 60_000))
                : 0,
            })
          : linuxAutoRunCommand(sampleFileName(s.entry), s.autoRunArgs, s.locale),
      'a execução da amostra',
      // Nunca repete o pedido: o agente pode te-lo recebido, e a amostra rodaria duas vezes. No
      // Android, a instalacao compila o aplicativo e demora.
      { retryStart: false, ...(os === 'android' && { waitMs: 5 * 60_000 }) },
    );
  } catch (err) {
    await fail(
      s,
      agentBusy(err)
        ? 'o agente da VM não confirmou a execução a tempo (VM ocupada); confira no console se a amostra rodou'
        : `o agente da VM falhou: ${reason(err).slice(0, 160)}`,
    );
    return;
  }
  const line = out.trim().split(/\r?\n/).at(-1) ?? '';
  if (line === 'AUTORUN_SEM_AMOSTRA') {
    await fail(s, 'a amostra não foi encontrada no CD da VM');
    return;
  }
  if (line === 'AUTORUN_SEM_USUARIO') {
    await fail(s, 'não há sessão interativa logada na VM para executar a amostra');
    return;
  }
  const refused = /^AUTORUN_APK\|(\w*)/.exec(line);
  if (refused) {
    await fail(s, `o Android recusou o aplicativo (${refused[1] || 'UNKNOWN'})`);
    return;
  }
  const failed = /^AUTORUN_FALHOU\|(-?\d+)/.exec(line);
  if (failed && !windows) {
    await fail(
      s,
      failed[1] === '203'
        ? 'o Linux não conseguiu abrir a amostra (arquitetura sem suporte ou interpretador ausente)'
        : `o systemd não abriu a amostra (código ${failed[1]})`,
    );
    return;
  }
  if (failed?.[1] === '4' && s.entry.url) {
    await fail(s, 'o navegador escolhido não está instalado na VM');
    return;
  }
  if (failed) {
    await fail(s, `a tarefa que abre a amostra terminou com o código ${failed[1]}`);
    return;
  }
  const ok = /^AUTORUN_OK\|(.+)$/.exec(line);
  if (!ok) {
    await fail(s, 'resposta inesperada da VM ao executar a amostra');
    return;
  }
  const user = ok[1].trim().slice(0, 120);
  // O automatico dura o que o admin escolheu, contado daqui; o boot ja passou.
  const expiresAt = s.auto ? await autoDeadline(s.reboot) : s.expiresAt;
  await prisma.sandboxSession.update({
    where: { id: s.id },
    data: {
      autoRun: 'DONE',
      autoRunAt: new Date(),
      autoRunUser: user,
      autoRunSysmon: sysmon,
      expiresAt,
      ...(s.reboot && {
        rebootDueAt: new Date(Date.now() + env.SANDBOX_REBOOT_DELAY_S * 1000),
      }),
      // Os arquivos que ela gravar, depois do mesmo tempo (lib/sandbox-dropped.ts).
      ...(env.SANDBOX_DROPPED_MAX_FILES > 0 && {
        droppedFilesAt: new Date(Date.now() + env.SANDBOX_MEMDUMP_DELAY_S * 1000),
      }),
      // Dump de memoria pedido ao abrir (plans/novas-analises, item 3): depois de a amostra rodar
      // um tempo (desempacotar, injetar).
      ...(s.memoryDump && {
        memoryDumpAt: new Date(Date.now() + env.SANDBOX_MEMDUMP_DELAY_S * 1000),
      }),
    },
  });
  if (s.interact && windows) await startInteraction(s, expiresAt);
  // No historico da amostra: quem pediu (o analista do ambiente), em que conta e se com o Sysmon.
  await recordEvent(prisma, {
    entryId: s.entryId,
    actorId: s.auto ? null : s.analystId,
    type: 'SANDBOX_AUTORUN',
    toValue: sysmon ? 'sysmon' : 'no-sysmon',
    detail: user,
  });
  log.info(
    `[sandbox] amostra executada no ambiente ${s.id} (${user}, Sysmon ${sysmon ? 'sim' : 'não'})`,
  );
}

let running = false;

/** Uma rodada: os ambientes em execucao que pediram e ainda nao rodaram. Nunca lanca. */
export async function autoRunTick(now = Date.now()): Promise<void> {
  if (running) return;
  running = true;
  try {
    const waiting = await prisma.sandboxSession.findMany({
      where: { status: 'RUNNING', autoRun: 'PENDING', vmid: { not: null } },
      select: {
        id: true,
        entryId: true,
        analystId: true,
        node: true,
        vmid: true,
        startedAt: true,
        createdAt: true,
        memoryDump: true,
        autoRunArgs: true,
        autoRunExport: true,
        tlsInspect: true,
        tlsCaAt: true,
        scriptsAt: true,
        interact: true,
        reboot: true,
        auto: true,
        apiMonitor: true,
        expiresAt: true,
        os: true,
        locale: true,
        browser: true,
        entry: { select: { originalFilename: true, url: true } },
      },
    });
    for (const s of waiting) {
      await step(s, now).catch((err: unknown) =>
        log.warn(`[sandbox] execução automática do ambiente ${s.id}: ${reason(err)}`),
      );
    }
  } finally {
    running = false;
  }
}

/** Liga a conferencia periodica (so com o sandbox ligado). Ambiente que caiu no meio volta a esperar. */
export async function startAutoRun(): Promise<void> {
  if (!sandboxEnabled) return;
  // A API caiu no meio de uma execucao: nao se sabe se a amostra rodou; melhor avisar que falhou.
  await prisma.sandboxSession.updateMany({
    where: { autoRun: 'RUNNING' },
    data: {
      autoRun: 'FAILED',
      autoRunError: 'a API reiniciou durante a execução; confira no console se a amostra rodou',
      autoRunAt: new Date(),
    },
  });
  const timer = setInterval(() => void autoRunTick(), autoRunTiming.tickMs);
  timer.unref();
}

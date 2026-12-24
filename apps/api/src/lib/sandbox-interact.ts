import { log, reason } from './log';
import { prisma } from './prisma';
import { androidClicksCommand } from './sandbox-android';
import { guestRun } from './sandbox-artifacts';
import { runnerMouse } from './sandbox-control';
import { powershell } from './sandbox-memdump';

/**
 * O usuario simulado. Instaladores e documentos esperam por alguem: sem um clique em "Avancar" ou
 * "Habilitar conteudo", a amostra nao faz nada. Sao duas partes:
 *
 *  - o mouse, mexido de fora pelo runner (apps/qemu-runner/src/mouse.ts), sem processo na VM;
 *  - um ajudante na sessao do usuario, que acha pela UI Automation os botoes que fazem a amostra
 *    andar e os aciona. Cada clique fica registrado, com a janela.
 *
 * O ajudante nunca aperta "Cancelar", "Nao" ou "Desinstalar", nem mexe no menu Iniciar, na barra de
 * tarefas ou nas pastas.
 */

const DIR = 'C:\\Windows\\Temp';
const HELPER = `${DIR}\\wuuser.ps1`;
const CLICKS = `${DIR}\\wuuser.log`;

/** Caixas e opcoes a marcar antes de seguir (o aceite dos termos, nunca a recusa deles). */
export const ACCEPTS =
  /^(?!.*(?:\bnot\b|n't\b|\bn[ãa]o\b|\bno\b|\bnicht\b|\bpas\b)).{0,40}\b(?:accept|agree|aceito|concordo|acepto|accetto|akzeptiere|accepte)\b/i;
/** Botoes que fazem a amostra andar. */
export const PROCEEDS =
  /^(?:next|install(?: now)?|continue|continue anyway|run|run anyway|more info|yes|yes to all|ok|open|allow|allow access|finish|done|start|extract|unzip|update|enable (?:content|editing|macros)|i (?:agree|accept)|agree|accept|got it|launch|proceed|setup|close|avançar|próximo|seguinte|instalar(?: agora)?|continuar|executar|executar assim mesmo|mais informações|sim|sim para todos|abrir|permitir|permitir acesso|concluir|iniciar|extrair|atualizar|habilitar (?:conteúdo|edição|macros)|(?:eu )?(?:aceito|concordo)|aceitar|concordar|entendi|fechar|siguiente|aceptar|sí|ejecutar|habilitar contenido|weiter|ja|installieren|ausführen|inhalt aktivieren|suivant|installer|oui|exécuter|activer le contenu)\s*[>»→.…]*$/i;

/** O ajudante. Roda na sessao do usuario por `minutes` e apaga o proprio arquivo ao comecar. */
export function helperScript(minutes: number): string {
  // O .NET entende estas expressoes como o JavaScript; aspas simples dobradas para o PowerShell.
  const re = (r: RegExp) => `'${r.source.replace(/'/g, "''")}'`;
  return [
    '# WIN_UPDATE_USER',
    '$ErrorActionPreference = "SilentlyContinue"',
    'Remove-Item -LiteralPath $PSCommandPath -Force',
    'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, UIAutomationClientsideProviders',
    `$accepts = ${re(ACCEPTS)}`,
    `$proceeds = ${re(PROCEEDS)}`,
    '$el = [Windows.Automation.AutomationElement]',
    '$ct = [Windows.Automation.ControlType]',
    '$tree = [Windows.Automation.TreeScope]',
    // Sem isto, no PowerShell, um botao do Win32 (MessageBox, instalador) aparece como um painel sem
    // acao nenhuma, e nada e clicado (visto num Windows 10 de verdade). O registro so funciona depois
    // da primeira leitura da tela.
    '$null = $el::RootElement.FindAll($tree::Children, [Windows.Automation.Condition]::TrueCondition)',
    '[Windows.Automation.ClientSettings]::RegisterClientSideProviderAssembly([UIAutomationClientsideProviders.UIAutomationClientSideProviders].Assembly.GetName())',
    '$kinds = $ct::CheckBox, $ct::RadioButton, $ct::Button, $ct::SplitButton, $ct::Hyperlink | ForEach-Object { New-Object Windows.Automation.PropertyCondition($el::ControlTypeProperty, $_) }',
    '$cond = New-Object Windows.Automation.OrCondition([Windows.Automation.Condition[]]$kinds)',
    '$shell = "Shell_TrayWnd", "Shell_SecondaryTrayWnd", "Progman", "WorkerW", "Windows.UI.Core.CoreWindow"',
    '$seen = @{}',
    `$end = (Get-Date).AddMinutes(${minutes})`,
    'function Use-Element($e, $choice) {',
    '  $p = $null',
    '  if ($e.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$p)) {',
    "    if ([string]$p.Current.ToggleState -eq 'On') { return $false }",
    '    $p.Toggle(); return $true',
    '  }',
    '  if ($e.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$p)) {',
    '    if ($p.Current.IsSelected) { return $false }',
    '    $p.Select(); return $true',
    '  }',
    '  if (-not $choice -and $e.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $p.Invoke(); return $true }',
    '  return $false',
    '}',
    'while ((Get-Date) -lt $end) {',
    '  foreach ($w in $el::RootElement.FindAll($tree::Children, [Windows.Automation.Condition]::TrueCondition)) {',
    '    $c = $w.Current',
    '    if ($shell -contains $c.ClassName) { continue }',
    '    $proc = (Get-Process -Id $c.ProcessId).ProcessName; $title = [string]$c.Name; $owner = $c.ProcessId',
    // Do explorer, so os avisos (abrir arquivo, SmartScreen antigo), nunca as pastas.
    "    if ($proc -eq 'explorer' -and $c.ClassName -ne '#32770') { continue }",
    '    $found = @($w.FindAll($tree::Descendants, $cond))',
    '    $choices = @($found | Where-Object { $_.Current.ControlType -eq $ct::CheckBox -or $_.Current.ControlType -eq $ct::RadioButton })',
    '    foreach ($e in ($choices + @($found | Where-Object { $choices -notcontains $_ }))) {',
    '      $i = $e.Current',
    "      $name = ([string]$i.Name -replace '&', '').Trim()",
    '      if (-not $name -or -not $i.IsEnabled -or $i.IsOffscreen) { continue }',
    '      $choice = $i.ControlType -eq $ct::CheckBox -or $i.ControlType -eq $ct::RadioButton',
    '      if ($choice) { if ($name -notmatch $accepts) { continue } } elseif ($name -notmatch $proceeds) { continue }',
    // A barra de titulo tem um "Fechar" que encerraria a amostra. Alguns programas desenham a deles, sem
    // identificacao: vale o canto da janela. No navegador, fechar e sempre a janela ou a aba.
    "      if ($i.AutomationId -eq 'Close' -or $i.ClassName -like '*TitleBar*') { continue }",
    "      if ($name -match '^(close|fechar)$') {",
    "        if ('msedge', 'chrome', 'firefox', 'iexplore' -contains $proc) { continue }",
    '        $b = $i.BoundingRectangle; $f = $c.BoundingRectangle',
    '        if ($b.Top - $f.Top -lt 16 -and $f.Right - $b.Right -lt 16) { continue }',
    '      }',
    "      $key = (($e.GetRuntimeId() -join '.') + '|' + $name)",
    '      if ($seen[$key] -ge 2) { continue }',
    '      if (-not (Use-Element $e $choice)) { continue }',
    '      $seen[$key]++',
    "      $o = [ordered]@{ t = (Get-Date).ToUniversalTime().ToString('o'); p = $owner; a = $proc; w = $title; b = $name }",
    `      Add-Content -LiteralPath '${CLICKS}' -Value (ConvertTo-Json -InputObject $o -Compress) -Encoding UTF8`,
    '      Start-Sleep -Milliseconds (Get-Random -Minimum 700 -Maximum 1800)',
    '    }',
    '  }',
    '  Start-Sleep -Seconds 2',
    '}',
  ].join('\n');
}

/**
 * Poe o ajudante na sessao do usuario, por uma tarefa interativa que so o dispara e some (o mesmo
 * caminho da execucao automatica). Responde USER_OK ou USER_NONE.
 */
export function helperCommand(minutes: number): string[] {
  const body = Buffer.from(helperScript(minutes), 'utf8').toString('base64');
  return powershell(
    [
      '# WIN_UPDATE_USER_ON',
      '$user = (Get-CimInstance Win32_ComputerSystem).UserName',
      "if (-not $user) { 'USER_NONE'; exit 0 }",
      // Com BOM: sem ele, o PowerShell 5.1 le os acentos na pagina de codigo do sistema.
      `$text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${body}'))`,
      `[IO.File]::WriteAllText('${HELPER}', $text, (New-Object Text.UTF8Encoding($true)))`,
      `$start = 'Start-Process powershell.exe -WindowStyle Hidden -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File ${HELPER}"'`,
      '$enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($start))',
      "$task = 'WindowsUpdate-' + (Get-Random -Minimum 10000 -Maximum 99999)",
      "$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -WindowStyle Hidden -EncodedCommand ' + $enc)",
      '$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited',
      'Register-ScheduledTask -TaskName $task -Action $action -Principal $principal -Force | Out-Null',
      'Start-ScheduledTask -TaskName $task',
      'Start-Sleep -Seconds 1',
      "for ($i = 0; $i -lt 10 -and (Get-ScheduledTask -TaskName $task).State -eq 'Running'; $i++) { Start-Sleep -Seconds 1 }",
      'Unregister-ScheduledTask -TaskName $task -Confirm:$false',
      "'USER_OK'",
    ].join('\n'),
  );
}

export function clicksCommand(): string[] {
  return powershell(
    [
      '# WIN_UPDATE_USER_CLICKS',
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
      `if (Test-Path -LiteralPath '${CLICKS}') { Get-Content -LiteralPath '${CLICKS}' -Encoding UTF8 -TotalCount 300 }`,
    ].join('\n'),
  );
}

export interface Click {
  /** Hora no relogio da VM. */
  time: string;
  app: string | null;
  window: string | null;
  button: string;
}

const CLICKS_MAX = 300;

export function parseClicks(out: string): Click[] {
  const clicks: Click[] = [];
  const text = (v: unknown, max: number) =>
    typeof v === 'string' && v.trim() ? v.replaceAll('\0', '').trim().slice(0, max) : null;
  for (const line of out.split(/\r?\n/)) {
    const raw = line.replace(/^\uFEFF/, '').trim();
    if (!raw.startsWith('{')) continue;
    try {
      const o = JSON.parse(raw) as Record<string, unknown>;
      const button = text(o.b, 200);
      const at = new Date(String(o.t));
      if (!button || Number.isNaN(at.getTime())) continue;
      clicks.push({ time: at.toISOString(), app: text(o.a, 100), window: text(o.w, 200), button });
    } catch {
      /* linha cortada: vem inteira na proxima leitura */
    }
  }
  return clicks.slice(0, CLICKS_MAX);
}

type Vm = { id: string; node: string; vmid: number | null };

/** Comeca o usuario simulado ate o fim do ambiente. Melhor esforco: nunca lanca. */
export async function startInteraction(s: Vm, until: Date): Promise<void> {
  if (!s.vmid) return;
  const seconds = Math.max(
    60,
    Math.min(4 * 3600, Math.round((until.getTime() - Date.now()) / 1000)),
  );
  await runnerMouse(s.vmid, seconds).catch((err: unknown) =>
    log.warn(`[usuario] mouse do ambiente ${s.id}: ${reason(err)}`),
  );
  await guestRun(
    s.node,
    s.vmid,
    helperCommand(Math.ceil(seconds / 60)),
    'o início do usuário simulado',
    { retryStart: false },
  ).then(
    (out) => {
      if (!out.includes('USER_OK')) log.warn(`[usuario] ambiente ${s.id}: sem usuário logado`);
    },
    (err: unknown) => log.warn(`[usuario] ajudante do ambiente ${s.id}: ${reason(err)}`),
  );
}

export async function collectClicks(sessionId: string): Promise<void> {
  const s = await prisma.sandboxSession.findUnique({
    where: { id: sessionId },
    select: { node: true, vmid: true, interact: true, autoRun: true, os: true },
  });
  if (!s?.vmid || !s.interact || s.autoRun !== 'DONE') return;
  const clicks = parseClicks(
    await guestRun(
      s.node,
      s.vmid,
      s.os === 'android' ? androidClicksCommand() : clicksCommand(),
      'a leitura dos cliques',
    ),
  );
  if (clicks.length) {
    await prisma.sandboxSession.update({
      where: { id: sessionId },
      data: { clicks: clicks as unknown as object[] },
    });
  }
}

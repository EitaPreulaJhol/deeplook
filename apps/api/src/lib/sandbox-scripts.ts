import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

import { env } from '../env';
import type { Prisma } from '../generated/prisma/client';
import { log, reason } from './log';
import { prisma } from './prisma';
import { type SampleTree, sampleTree } from './sample-tree';
import { sampleFileName } from './sandbox';
import { guestRun } from './sandbox-artifacts';
import { sandboxChild } from './sandbox-children';
import { powershell } from './sandbox-memdump';
import { analyzeScript, type ScriptInfo } from './script-analysis';
import { publicName } from './sysmon';
import { apiTime, sysmonOffset } from './sysmon-store';

/**
 * Os scripts como rodaram, ja sem a ofuscacao de fora. Duas fontes do proprio Windows, ligadas pelo
 * agente antes da amostra (o template nao muda):
 *
 *  - o registro de blocos do PowerShell (evento 4104), que guarda cada bloco na hora de compilar;
 *  - o AMSI (ETW, provedor Microsoft-Antimalware-Scan-Interface), por onde passam as macros do Office,
 *    o VBScript, o JScript, o PowerShell e os assemblies .NET carregados da memoria.
 *
 * O AMSI vai para um arquivo .etl. A cada leitura, uma sessao nova comeca antes de a antiga parar: o
 * arquivo parado e lido e apagado, sem intervalo sem registro.
 */

const PS_LOG = 'Microsoft-Windows-PowerShell/Operational';
const AMSI = '{2A576B87-09A7-520E-C21A-4942F0271D67}';
/** Nomes das sessoes de rastreamento, sem pista do laboratorio. A do boot nasce no reinicio. */
const TRACE = 'WdiDiag';
export const BOOT_TRACE = `${TRACE}Boot`;
const TRACE_DIR = 'C:\\Windows\\Temp';

export const SCRIPTS_SESSION_MAX = 500;
/** Por script, em bytes. Um assembly maior que isto nao passa pelo ETW (64 KB por evento). */
const SCRIPT_MAX = 256 * 1024;
/** Tudo de uma leitura, antes e depois do gzip (a saida do agente cai perto de 1,5 MB). */
const READ_MAX = 6 * 1024 * 1024;
const PACKED_MAX = 1024 * 1024;

/** Liga o registro. Devolve SCRIPTS_ON. */
export function scriptsOnCommand(): string[] {
  return powershell(
    [
      '# WIN_UPDATE_SCRIPTS_ON',
      "$k = 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\PowerShell\\ScriptBlockLogging'",
      'New-Item -Path $k -Force | Out-Null',
      'Set-ItemProperty -Path $k -Name EnableScriptBlockLogging -Value 1 -Type DWord',
      `& wevtutil.exe sl '${PS_LOG}' /e:true /ms:67108864 2>&1 | Out-Null`,
      ...startTrace('$next'),
      "'SCRIPTS_ON'",
    ].join('\n'),
  );
}

/** Comeca a sessao que nao esta no ar ($next) e deixa em $cur as que estavam. */
const startTrace = (next: string) => [
  `$cur = @('${TRACE}A', '${TRACE}B', '${BOOT_TRACE}') | Where-Object { & logman.exe query $_ -ets 2>&1 | Out-Null; $LASTEXITCODE -eq 0 }`,
  `${next} = if ($cur -contains '${TRACE}A') { '${TRACE}B' } else { '${TRACE}A' }`,
  `$file = '${TRACE_DIR}\\' + ${next} + (Get-Date -Format 'HHmmssfff') + '.etl'`,
  `& logman.exe start ${next} -p '${AMSI}' 0xffffffffffffffff 0xff -o $file -ets 2>&1 | Out-Null`,
];

/** Os scripts do proprio DeepLook (agente), que nao podem aparecer como da amostra. */
const OWN =
  'wuuser|__cmdletization|WIN_UPDATE_|Microsoft-Windows-Sysmon/Operational|Get-CimInstance Win32_Process \\| Select';

/**
 * Le o que ha de novo: uma linha JSON por script, o conjunto em gzip e Base64. `after` e a hora (da
 * VM) do ultimo bloco do PowerShell ja lido.
 */
export function scriptsReadCommand(after: Date | null): string[] {
  const time = after ? ` and TimeCreated[@SystemTime>='${after.toISOString()}']` : '';
  return powershell(
    [
      '# WIN_UPDATE_SCRIPTS_READ',
      '$ErrorActionPreference = "SilentlyContinue"',
      `$own = '${OWN}'`,
      '$lines = New-Object Collections.Generic.List[string]',
      '$total = 0; $cut = $false',
      'function Add-Item2($s, $e, $a, $n, $i, $k, $m, $size, [byte[]]$b) {',
      `  if ($script:total -gt ${READ_MAX}) { $script:cut = $true; return }`,
      `  if ($b.Length -gt ${SCRIPT_MAX}) { $b = $b[0..${SCRIPT_MAX - 1}] }`,
      '  $script:total += $b.Length',
      "  $o = [ordered]@{ s = $s; t = $e.TimeCreated.ToUniversalTime().ToString('o'); p = $e.ProcessId; a = [string]$a; n = [string]$n; i = [string]$i; k = $k; m = $m; z = $size; b = [Convert]::ToBase64String($b) }",
      '  $script:lines.Add((ConvertTo-Json -InputObject $o -Compress))',
      '}',
      ...startTrace('$next'),
      'foreach ($n in $cur) { & logman.exe stop $n -ets 2>&1 | Out-Null }',
      `foreach ($e in (Get-WinEvent -LogName '${PS_LOG}' -FilterXPath "*[System[EventID=4104${time}]]" -Oldest -MaxEvents 2000)) {`,
      '  $p = $e.Properties; $t = [string]$p[2].Value',
      '  if ($t -match $own) { continue }',
      "  Add-Item2 'ps' $e 'PowerShell' $p[4].Value $p[3].Value $p[0].Value $p[1].Value $t.Length ([Text.Encoding]::UTF8.GetBytes($t))",
      '}',
      `foreach ($f in (Get-ChildItem '${TRACE_DIR}' -Filter '${TRACE}*.etl' | Where-Object { $_.FullName -ne $file })) {`,
      '  foreach ($e in (Get-WinEvent -Path $f.FullName -Oldest | Where-Object { $_.Id -eq 1101 })) {',
      '    $p = $e.Properties',
      // session, scanStatus, scanResult, appname, contentname, contentsize, originalsize, content...
      '    $b = $p[7].Value',
      '    if ($b -isnot [byte[]] -or -not $b.Length) { continue }',
      '    if ([Text.Encoding]::Unicode.GetString($b) -match $own) { continue }',
      "    Add-Item2 'amsi' $e $p[3].Value $p[4].Value '' 1 1 $p[6].Value $b",
      '  }',
      '  Remove-Item -LiteralPath $f.FullName -Force',
      '}',
      '$ms = New-Object IO.MemoryStream',
      '$gz = New-Object IO.Compression.GZipStream($ms, [IO.Compression.CompressionMode]::Compress, $true)',
      'foreach ($l in $lines) {',
      `  if ($ms.Length -gt ${PACKED_MAX}) { $cut = $true; break }`,
      '  $raw = [Text.Encoding]::UTF8.GetBytes($l + "`n"); $gz.Write($raw, 0, $raw.Length); $gz.Flush()',
      '}',
      '$gz.Close()',
      "'SCRIPTS|' + [int]$cut + '|' + [Convert]::ToBase64String($ms.ToArray())",
    ].join('\n'),
  );
}

export interface RanScript {
  source: 'powershell' | 'amsi';
  time: Date;
  pid: number | null;
  app: string | null;
  name: string | null;
  /** O tamanho do original; `bytes` pode ser so o comeco. */
  size: number;
  truncated: boolean;
  bytes: Buffer;
}

const clean = (v: unknown, max: number) =>
  typeof v === 'string' && v.trim() ? v.replaceAll('\0', '').trim().slice(0, max) : null;

/** A saida da leitura. Os blocos grandes do PowerShell vem em partes: aqui viram um so. */
export function parseScripts(out: string): { cut: boolean; scripts: RanScript[] } {
  const line = out.trim().split(/\r?\n/).at(-1) ?? '';
  const m = /^SCRIPTS\|([01])\|([A-Za-z0-9+/=]*)$/.exec(line);
  if (!m) throw new Error('resposta inesperada da VM ao ler os scripts');
  const raw = m[2]
    ? gunzipSync(Buffer.from(m[2], 'base64'), { maxOutputLength: 32 * 1024 * 1024 }).toString(
        'utf8',
      )
    : '';
  const scripts: RanScript[] = [];
  const blocks = new Map<string, { script: RanScript; parts: Map<number, Buffer>; of: number }>();
  for (const text of raw.split('\n')) {
    if (!text) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(text) as Record<string, unknown>;
    } catch {
      continue;
    }
    const time = new Date(String(o.t));
    if (Number.isNaN(time.getTime())) continue;
    const bytes = Buffer.from(String(o.b ?? ''), 'base64');
    const script: RanScript = {
      source: o.s === 'amsi' ? 'amsi' : 'powershell',
      time,
      pid: Number.isInteger(o.p) ? (o.p as number) : null,
      app: clean(o.a, 200),
      name: clean(o.n, 500),
      size: Number(o.z) || bytes.length,
      truncated: false,
      bytes,
    };
    script.truncated = script.source === 'amsi' && script.size > bytes.length;
    const id = clean(o.i, 100);
    const of = Number(o.m) || 1;
    if (script.source === 'amsi' || of <= 1 || !id) {
      scripts.push(script);
      continue;
    }
    const block = blocks.get(id) ?? { script, parts: new Map<number, Buffer>(), of };
    if (!blocks.has(id)) {
      blocks.set(id, block);
      scripts.push(script);
    }
    block.parts.set(Number(o.k), bytes);
  }
  for (const { script, parts, of } of blocks.values()) {
    script.bytes = Buffer.concat([...parts].sort(([a], [b]) => a - b).map(([, b]) => b));
    script.size = script.bytes.length;
    script.truncated = parts.size < of;
  }
  return { cut: m[1] === '1', scripts };
}

/** O texto de um conteudo do AMSI: UTF-16 (macros, WSH, PowerShell) ou UTF-8; null se binario. */
export function scriptText(bytes: Buffer): string | null {
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) return null;
  const sample = bytes.subarray(0, 2000);
  let zeros = 0;
  for (let i = 1; i < sample.length; i += 2) if (sample[i] === 0) zeros += 1;
  const text = bytes.toString(zeros > sample.length / 4 ? 'utf16le' : 'utf8').replaceAll('\0', '');
  const odd = text.slice(0, 2000).match(/[^\P{Cc}\t\r\n]|\ufffd/gu)?.length ?? 0;
  return odd > Math.min(2000, text.length) / 20 ? null : text;
}

/** O que o Windows roda sozinho em todo PowerShell: nao e da amostra e so faz volume. */
const NOISE =
  /^\s*(?:prompt|\$global:\?|exit|\{?\s*Set-StrictMode -Version 1; \$_\.|\$this\.Exception|#\s*Copyright|function Out-Default|@\{?\s*GUID)/i;

/** O nome que diz a linguagem ao analisador (script-analysis.ts). */
const fileNameOf = (s: Pick<RanScript, 'source' | 'app'>): string => {
  if (s.source === 'powershell' || /powershell/i.test(s.app ?? '')) return 'x.ps1';
  if (/jscript|javascript/i.test(s.app ?? '')) return 'x.js';
  if (/vbscript|vba|office/i.test(s.app ?? '')) return 'x.vbs';
  return 'x.txt';
};

type Summary = Pick<ScriptInfo, 'language' | 'risk' | 'findings' | 'urls'>;

/** Guarda os scripts novos de um ambiente (o mesmo conteudo, uma vez so). */
export async function storeScripts(
  sessionId: string,
  scripts: RanScript[],
  sample: { id: string; title: string; ownerId: string; sha256: string | null },
): Promise<number> {
  let room = SCRIPTS_SESSION_MAX - (await prisma.sandboxScript.count({ where: { sessionId } }));
  let created = 0;
  for (const s of scripts) {
    if (room <= 0) break;
    const text = scriptText(s.bytes);
    if (text !== null && (!text.trim() || NOISE.test(text))) continue;
    // O AMSI e o 4104 trazem o mesmo bloco em codificacoes diferentes: o hash e do texto.
    const content = text === null ? s.bytes : Buffer.from(text, 'utf8');
    const sha256 = createHash('sha256').update(content).digest('hex');
    const known = await prisma.sandboxScript.findUnique({
      where: { sessionId_sha256: { sessionId, sha256 } },
      select: { id: true },
    });
    if (known) continue;
    let analysis: Summary | null = null;
    if (text !== null) {
      const info = analyzeScript(content, fileNameOf(s));
      if (info) {
        const { language, risk, findings, urls } = info;
        analysis = { language, risk, findings: findings.slice(0, 50), urls: urls.slice(0, 50) };
      }
    }
    // Um assembly .NET carregado da memoria: nunca tocou o disco, e aqui esta inteiro.
    let childEntryId: string | null = null;
    if (text === null && !s.truncated && s.bytes[0] === 0x4d && s.bytes[1] === 0x5a) {
      const name = `${(s.name?.split(',')[0].split(/[\\/]/).pop() ?? '').replace(/[^\w.-]+/g, '_').slice(0, 80) || 'assembly'}`;
      childEntryId = await sandboxChild(
        sample,
        {
          sha256,
          name: /\.(exe|dll)$/i.test(name) ? name : `${name}.dll`,
          title: `${name} (.NET da memória, no sandbox)`,
          description: `Assembly .NET carregado da memória pela execução de "${sample.title}" no sandbox (AMSI).`,
        },
        () => Promise.resolve(s.bytes),
      ).catch((err: unknown) => {
        log.warn(`[scripts] amostra filha do ambiente ${sessionId}: ${reason(err)}`);
        return null;
      });
    }
    await prisma.sandboxScript.create({
      data: {
        sessionId,
        source: s.source,
        time: s.time,
        pid: s.pid,
        app: s.app,
        name: s.name,
        sha256,
        size: s.size,
        truncated: s.truncated,
        text,
        childEntryId,
        ...(analysis && {
          analysis: JSON.parse(
            JSON.stringify(analysis).replaceAll('\\u0000', ''),
          ) as Prisma.InputJsonValue,
        }),
      },
    });
    created += 1;
    room -= 1;
  }
  return created;
}

type Vm = { id: string; node: string; vmid: number | null };

/** Liga o registro na VM. A falha nao impede a execucao: o motivo aparece na tela. */
export async function enableScripts(s: Vm): Promise<void> {
  if (!s.vmid || env.SANDBOX_SCRIPTS !== 'true') return;
  let error: string | null = null;
  try {
    const out = await guestRun(
      s.node,
      s.vmid,
      scriptsOnCommand(),
      'a ativação do registro de scripts',
    );
    if (!out.includes('SCRIPTS_ON')) throw new Error('a VM não confirmou o registro de scripts');
  } catch (err) {
    error = reason(err).slice(0, 300);
    log.warn(`[scripts] registro do ambiente ${s.id} não ligado: ${error}`);
  }
  await prisma.sandboxSession.update({
    where: { id: s.id },
    data: { scriptsAt: new Date(), scriptsError: error },
  });
}

/** Uma leitura (na coleta dos artefatos). */
export async function collectScripts(sessionId: string): Promise<number> {
  const session = await prisma.sandboxSession.findUnique({
    where: { id: sessionId },
    select: {
      node: true,
      vmid: true,
      scriptsAt: true,
      scriptsError: true,
      scriptsReadTo: true,
      entry: { select: { id: true, title: true, ownerId: true, sha256: true } },
    },
  });
  if (!session?.vmid || !session.scriptsAt || session.scriptsError) return 0;
  const out = await guestRun(
    session.node,
    session.vmid,
    scriptsReadCommand(session.scriptsReadTo),
    'a leitura dos scripts',
    // Nunca repete: a leitura para e apaga o rastreamento, e a segunda viria vazia.
    { waitMs: 90_000, retryStart: false },
  );
  const { scripts: read, cut } = parseScripts(out);
  // O que o agente rodou (filho do qemu-ga) nao e da VM.
  const agent = pidOwner(await processesOf(sessionId));
  const scripts = read.filter((s) => !/qemu-ga/i.test(agent(s.pid, s.time)?.parent ?? ''));
  if (cut) log.warn(`[scripts] ambiente ${sessionId}: leitura cortada no teto`);
  const created = await storeScripts(sessionId, scripts, session.entry);
  const last = read
    .filter((s) => s.source === 'powershell')
    .reduce((t, s) => Math.max(t, s.time.getTime()), session.scriptsReadTo?.getTime() ?? 0);
  if (last) {
    await prisma.sandboxSession.update({
      where: { id: sessionId },
      data: { scriptsReadTo: new Date(last) },
    });
  }
  return created;
}

export interface GuestOwner {
  pid: number;
  time: Date;
  guid: string | null;
  image: string | null;
  parent: string | null;
}

/** Os processos que o Sysmon viu nascer, em ordem. */
async function processesOf(sessionId: string): Promise<GuestOwner[]> {
  const rows = await prisma.sandboxSysmonEvent.findMany({
    where: { sessionId, eventId: 1 },
    orderBy: { time: 'asc' },
    select: { time: true, processGuid: true, image: true, data: true },
  });
  return rows.map((r) => {
    const d = r.data as Record<string, string | null>;
    return {
      pid: Number(d.ProcessId),
      time: r.time,
      guid: r.processGuid,
      image: r.image,
      parent: d.ParentImage ?? null,
    };
  });
}

/** De quem era o PID naquela hora: o ultimo processo que nasceu com ele antes dela. */
export function pidOwner(
  procs: GuestOwner[],
): (pid: number | null, time: Date) => GuestOwner | null {
  const byPid = new Map<number, GuestOwner[]>();
  for (const p of procs) byPid.set(p.pid, [...(byPid.get(p.pid) ?? []), p]);
  return (pid, time) => {
    const list = pid === null ? undefined : byPid.get(pid);
    return list?.filter((p) => p.time <= time).at(-1) ?? null;
  };
}

export interface ScriptView {
  id: string;
  source: string;
  time: string;
  pid: number | null;
  image: string | null;
  sample: boolean;
  app: string | null;
  name: string | null;
  sha256: string;
  size: number;
  truncated: boolean;
  text: string | null;
  analysis: Summary | null;
  childEntryId: string | null;
}

/** Os scripts de um ambiente, em ordem, com o processo de cada um. */
export async function scriptViews(sessionId: string, tree: SampleTree): Promise<ScriptView[]> {
  const [rows, procs, offsetMs] = await Promise.all([
    prisma.sandboxScript.findMany({ where: { sessionId }, orderBy: { time: 'asc' } }),
    processesOf(sessionId),
    sysmonOffset(sessionId),
  ]);
  if (!rows.length) return [];
  const owner = pidOwner(procs);
  return rows.map(({ analysis, time, sessionId: _session, ...r }) => {
    const by = owner(r.pid, time);
    return {
      ...r,
      time: apiTime(time, offsetMs),
      image: by?.image ?? null,
      sample: tree.has(by?.guid, time),
      analysis: analysis as Summary | null,
    };
  });
}

/** Os nomes que os scripts da amostra procuram, para os IOCs sugeridos. */
export async function scriptIndicators(entryId: string): Promise<string[]> {
  const sessions = await prisma.sandboxSession.findMany({
    where: { entryId, scripts: { some: {} } },
    select: { id: true, entry: { select: { originalFilename: true } } },
  });
  const hosts = new Set<string>();
  for (const s of sessions) {
    const tree = await sampleTree(s.id, sampleFileName(s.entry));
    for (const script of await scriptViews(s.id, tree)) {
      if (!script.sample) continue;
      for (const url of script.analysis?.urls ?? []) {
        const name = URL.canParse(url) ? publicName(new URL(url).hostname) : null;
        if (name) hosts.add(name);
      }
    }
  }
  return [...hosts];
}

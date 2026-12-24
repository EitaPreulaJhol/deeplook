import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import type { Prisma } from '../generated/prisma/client';
import { prisma } from './prisma';
import { androidCallsCommand } from './sandbox-android';
import { guestRun } from './sandbox-artifacts';
import { powershell } from './sandbox-memdump';

/**
 * Monitor de API (apimon/, em C): uma DLL carregada na amostra antes da primeira instrucao dela, que
 * anota o que o Sysmon nao ve. Vai para a VM no proprio CD da amostra, que e ejetado antes de ela
 * abrir, e escreve um registro por processo numa pasta da VM. Aqui: os arquivos, a leitura aos
 * poucos, a guarda sem repeticao e as categorias.
 *
 * O monitor mora no processo da amostra: ela pode encontra-lo, apaga-lo ou evita-lo (chamando o
 * kernel direto). O que ele mostra e verdade; o que ele nao mostra nao prova nada.
 */

export const MONITOR_FILES = ['wcm64.exe', 'wcm64.dll', 'wcm32.exe', 'wcm32.dll'] as const;
/** Onde ele fica na VM, com nome de componente do Windows. */
export const MONITOR_DIR = 'C:\\ProgramData\\Microsoft\\Wcm';
const binDir = join(process.cwd(), 'apimon', 'bin');

/** A imagem da API traz o monitor compilado; em desenvolvimento, `sh apimon/build.sh apimon/bin`. */
export const monitorAvailable = (): boolean =>
  MONITOR_FILES.every((f) => existsSync(join(binDir, f)));
export const monitorPath = (file: string): string => join(binDir, file);

export const API_CATEGORIES = [
  'crypto',
  'network',
  'input',
  'environment',
  'memory',
  'execution',
  'file',
  'registry',
  'mutex',
  'system',
  // Android: SMS, contatos, camera, localizacao.
  'device',
] as const;
export type ApiCategory = (typeof API_CATEGORIES)[number];

const BY_NAME: [RegExp, ApiCategory][] = [
  // Os ganchos do Android (androidmon/hooks.js): Classe.metodo.
  [
    /^(?:SmsManager|ContentResolver|TelephonyManager|LocationManager|Camera|CameraManager|MediaRecorder|AudioRecord|NotificationListener|SecureSettings)\./,
    'device',
  ],
  [/^Cipher\./, 'crypto'],
  [/^(?:URL|WebView)\./, 'network'],
  [/^(?:Accessibility\w+|ClipboardManager|WindowManager)\./, 'input'],
  [/^(?:DevicePolicyManager\.|PackageManager\.set)/, 'system'],
  [
    /^(?:DexClassLoader|InMemoryDexClassLoader|Runtime|ProcessBuilder|PackageInstaller|Activity)\./,
    'execution',
  ],
  [/^(?:PackageManager|File|SystemProperties|Debug)\./, 'environment'],
  [/^(?:B?Crypt)/, 'crypto'],
  [
    /^(?:connect|send|recv|WSA|getaddrinfo|GetAddrInfo|gethostbyname|Internet|Http|WinHttp|URLDownload|DnsQuery)/,
    'network',
  ],
  [
    /^(?:SetWindowsHook|GetAsyncKeyState|RegisterRawInput|GetClipboard|SetClipboard|BitBlt)/,
    'input',
  ],
  [/^Reg/, 'registry'],
  [/Mutex/, 'mutex'],
  [/^(?:CreateFile|CopyFile|MoveFile|DeleteFile|FindFirstFile|GetFileAttributes)/, 'file'],
  [/^(?:CreateProcess|ShellExecute|LoadLibrary|CoCreateInstance)/, 'execution'],
  [
    /^(?:NtUnmap|VirtualAlloc|VirtualProtect|WriteProcess|ReadProcess|CreateRemoteThread|QueueUserAPC|SetThreadContext|OpenProcess|TerminateProcess)/,
    'memory',
  ],
  [/Service|AdjustTokenPrivileges/, 'system'],
];
/** O que sobra sao as checagens de ambiente: sono, depurador, idioma, memoria, janelas, processos. */
export const categoryOf = (api: string): ApiCategory =>
  BY_NAME.find(([re]) => re.test(api))?.[1] ?? 'environment';

/** Um argumento: texto, numero ou o comeco de um buffer. */
export type ApiArg = string | number | null | { size: number; text?: string; hex?: string };

export interface ApiCall {
  pid: number;
  image: string | null;
  time: Date;
  api: string;
  args: ApiArg[];
  result: string | null;
  /** A chamada partiu de memoria sem arquivo: codigo desempacotado ou injetado. */
  fromMemory: boolean;
  count: number;
}

function argument(v: unknown): ApiArg {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') return v.replaceAll('\0', '').slice(0, 1000);
  if (!v || typeof v !== 'object') return null;
  const { n, x } = v as { n?: unknown; x?: unknown };
  const bytes = Buffer.from(typeof x === 'string' ? x : '', 'hex');
  const size = Number(n) || bytes.length;
  if (!bytes.length) return { size };
  // Texto do Windows costuma ser UTF-16; o que sobra de zeros no fim e preenchimento.
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  const body = bytes.subarray(0, end);
  let zeros = 0;
  for (let i = 1; i < body.length; i += 2) if (body[i] === 0) zeros += 1;
  const wide = body.length > 3 && zeros >= Math.floor(body.length / 2) * 0.8;
  const text = wide
    ? bytes.subarray(0, end + (end % 2)).toString('utf16le')
    : body.toString('utf8');
  const odd = text.match(/[^\P{Cc}\t\r\n]|\ufffd/gu)?.length ?? 0;
  if (text && odd <= text.length / 50) return { size, text };
  return { size, hex: bytes.toString('hex') };
}

/** As linhas do registro de um processo. A primeira diz a imagem; as outras, uma chamada cada. */
export function parseCalls(pid: number, log: string, image: string | null): ApiCall[] {
  const calls: ApiCall[] = [];
  let current = image;
  for (const line of log.split('\n')) {
    if (!line.startsWith('{')) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof o.image === 'string') {
      current = o.image;
      continue;
    }
    const time = new Date(Number(o.t));
    if (typeof o.a !== 'string' || !/^\w[\w.]{1,79}$/.test(o.a) || Number.isNaN(time.getTime()))
      continue;
    const args = Array.isArray(o.g) ? o.g.map(argument) : [];
    calls.push({
      pid,
      image: current,
      time,
      api: o.a,
      args,
      result: typeof o.r === 'number' ? String(o.r) : null,
      fromMemory: o.m === 1,
      // O total de uma funcao que passou do teto (a ultima linha do processo).
      count: typeof o.total === 'number' ? o.total : 1,
    });
  }
  return calls;
}

/** Quanto se le por vez, antes do gzip, e quantas chamadas diferentes ficam por ambiente. */
const READ_MAX = 4 * 1024 * 1024;
export const CALLS_MAX = 10_000;

/** Le os registros a partir de onde parou: APIMON|<pid>|<novo fim>|<gzip em Base64>, um por processo. */
export function callsReadCommand(offsets: Record<string, number>): string[] {
  const known = Object.entries(offsets)
    .filter(([pid, n]) => /^\d+$/.test(pid) && Number.isSafeInteger(n))
    .map(([pid, n]) => `'${pid}' = ${n}`)
    .join('; ');
  return powershell(
    [
      '# WIN_UPDATE_APIMON',
      '$ErrorActionPreference = "SilentlyContinue"',
      `$from = @{ ${known} }`,
      `$left = ${READ_MAX}; $sent = 0`,
      `foreach ($f in (Get-ChildItem -LiteralPath '${MONITOR_DIR}' -Filter '*.log' | Sort-Object LastWriteTime)) {`,
      '  $id = $f.BaseName; $at = [long]$from[$id]',
      '  if ($left -le 0 -or $sent -gt 900000) { break }',
      "  $s = [IO.File]::Open($f.FullName, 'Open', 'Read', 'ReadWrite,Delete')",
      '  $n = [Math]::Min($s.Length - $at, $left)',
      '  if ($n -gt 0) {',
      "    $b = New-Object byte[] $n; $s.Seek($at, 'Begin') | Out-Null; $n = $s.Read($b, 0, $n)",
      // So linhas inteiras: o resto vem na proxima.
      '    $end = [Array]::LastIndexOf($b, [byte]10, $n - 1) + 1',
      '    if ($end -gt 0) {',
      '      $ms = New-Object IO.MemoryStream',
      '      $gz = New-Object IO.Compression.GZipStream($ms, [IO.Compression.CompressionMode]::Compress, $true)',
      '      $gz.Write($b, 0, $end); $gz.Close()',
      '      $t = [Convert]::ToBase64String($ms.ToArray()); $left -= $end; $sent += $t.Length',
      "      'APIMON|' + $id + '|' + ($at + $end) + '|' + $t",
      '    }',
      '  }',
      '  $s.Close()',
      '}',
      "'APIMON_FIM'",
    ].join('\n'),
  );
}

export function parseCallsRead(out: string): { pid: number; end: number; log: string }[] {
  return [...out.matchAll(/^APIMON\|(\d+)\|(\d+)\|([A-Za-z0-9+/=]+)\s*$/gm)].map((m) => ({
    pid: Number(m[1]),
    end: Number(m[2]),
    log: gunzipSync(Buffer.from(m[3], 'base64'), { maxOutputLength: 16 * 1024 * 1024 }).toString(
      'utf8',
    ),
  }));
}

/** O que torna duas chamadas a mesma: o processo, a funcao, os argumentos e de onde partiu. */
const keyOf = (c: ApiCall): string =>
  createHash('sha1')
    .update(JSON.stringify([c.pid, c.api, c.args, c.fromMemory]))
    .digest('hex');

/** Guarda as chamadas novas; as repetidas so somam. */
export async function storeCalls(sessionId: string, calls: ApiCall[]): Promise<number> {
  const merged = new Map<string, ApiCall>();
  for (const c of calls) {
    const key = keyOf(c);
    const seen = merged.get(key);
    if (seen) seen.count += c.count;
    else merged.set(key, { ...c });
  }
  const known = new Set(
    (
      await prisma.sandboxApiCall.findMany({
        where: { sessionId, key: { in: [...merged.keys()] } },
        select: { key: true },
      })
    ).map((k) => k.key),
  );
  const room = CALLS_MAX - (await prisma.sandboxApiCall.count({ where: { sessionId } }));
  const fresh = [...merged].filter(([key]) => !known.has(key)).slice(0, Math.max(0, room));
  await prisma.sandboxApiCall.createMany({
    data: fresh.map(([key, c]) => ({
      sessionId,
      key,
      pid: c.pid,
      image: c.image,
      api: c.api,
      category: categoryOf(c.api),
      args: c.args as Prisma.InputJsonValue,
      result: c.result,
      fromMemory: c.fromMemory,
      time: c.time,
      count: c.count,
    })),
    skipDuplicates: true,
  });
  const again = [...merged].filter(([key]) => known.has(key));
  if (again.length) {
    await prisma.$transaction(
      again.map(([key, c]) =>
        prisma.sandboxApiCall.update({
          where: { sessionId_key: { sessionId, key } },
          data: { count: { increment: c.count } },
        }),
      ),
    );
  }
  return fresh.length;
}

/** Uma leitura (na coleta dos artefatos). */
export async function collectCalls(sessionId: string): Promise<number> {
  const s = await prisma.sandboxSession.findUnique({
    where: { id: sessionId },
    select: {
      node: true,
      vmid: true,
      apiMonitor: true,
      apiOffsets: true,
      autoRun: true,
      os: true,
    },
  });
  if (!s?.vmid || !s.apiMonitor || s.autoRun !== 'DONE') return 0;
  const offsets = { ...((s.apiOffsets as Record<string, number> | null) ?? {}) };
  const out = await guestRun(
    s.node,
    s.vmid,
    s.os === 'android' ? androidCallsCommand(offsets) : callsReadCommand(offsets),
    'a leitura das chamadas de API',
    { waitMs: 60_000 },
  );
  const reads = parseCallsRead(out);
  if (!reads.length) return 0;
  // A imagem so vem na primeira linha de cada processo: nas leituras seguintes, a ja guardada.
  const images = new Map(
    (
      await prisma.sandboxApiCall.findMany({
        where: { sessionId, pid: { in: reads.map((r) => r.pid) } },
        distinct: ['pid'],
        select: { pid: true, image: true },
      })
    ).map((r) => [r.pid, r.image]),
  );
  const added = await storeCalls(
    sessionId,
    reads.flatMap((r) => parseCalls(r.pid, r.log, images.get(r.pid) ?? null)),
  );
  for (const r of reads) offsets[r.pid] = r.end;
  await prisma.sandboxSession.update({ where: { id: sessionId }, data: { apiOffsets: offsets } });
  return added;
}

/** Os mutexes que a amostra cria: bons indicadores, e o Sysmon nao os ve. */
export async function sampleMutexes(sessionId: string): Promise<string[]> {
  const rows = await prisma.sandboxApiCall.findMany({
    where: { sessionId, category: 'mutex' },
    orderBy: { time: 'asc' },
    select: { args: true },
  });
  const names = rows.flatMap((r) => (r.args as ApiArg[]).filter((a) => typeof a === 'string'));
  return [...new Set(names)].filter((n) => n.length > 2);
}

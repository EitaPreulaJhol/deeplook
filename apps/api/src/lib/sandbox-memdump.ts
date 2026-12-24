import { createHash } from 'node:crypto';

import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';

import { env } from '../env';
import { Prisma } from '../generated/prisma/client';
import { type AnalysisService, requestAnalysis, requestFailure } from './analysis-service';
import { createFileEntry } from './entry-create';
import { CANCELLED_REASON, isQueuePaused, registerQueueWaker, startJob } from './job-control';
import { log, reason } from './log';
import { prisma } from './prisma';
import { s3 } from './s3';
import { baseName, sampleTree } from './sample-tree';
import { sampleFileName } from './sandbox';
import { agentBusy, guestProcesses, guestRun } from './sandbox-artifacts';

/**
 * Dump de memoria dos processos da amostra no sandbox (plans/novas-analises, item 3).
 *
 * A memoria inteira da VM nao da: o usuario do runner nao tem o monitor do QEMU (Sys.Modify em /), e a
 * API do runner nao baixa arquivos do host. Em vez disso, dentro do clone, pelo agente (como SYSTEM):
 *
 *   1. os processos da arvore da amostra (pelo Sysmon), conferidos vivos na lista do agente;
 *   2. MiniDumpWriteDump com a memoria inteira e as informacoes das regioes, em %TEMP%, com gzip;
 *   3. o .gz lido em pedacos (Base64 na saida do agent/exec), conferido pelo SHA-256 e guardado no
 *      MinIO; o arquivo sai da VM no fim.
 *
 * Depois, o servico extract le o minidump (regioes privadas executaveis, PEs fora de imagem,
 * configuracao de familias) e os PEs achados viram amostras filhas, que passam pelo YARA, pelo capa
 * e pela extracao de configuracao como qualquer envio. O template nunca e tocado: tudo roda no clone.
 */

/** Tempos e tetos; os testes os encurtam. */
export const memdumpTiming = {
  tickMs: 10_000,
  /** Espera do dump (MiniDumpWriteDump e o gzip) e de cada pedaco. */
  dumpWaitMs: 5 * 60_000,
  chunkWaitMs: 60_000,
  serviceWaitMs: 120_000,
  retryEveryMs: 2000,
};

/**
 * Bytes por pedaco lido do guest. Medido no runner real (Windows 11, qemu-ga): 1 MB por leitura
 * (1,4 MB de Base64 na saida) passa em ~3 s; 2 MB derrubam o agente ("guest agent is not running")
 * e, com ele, o resto da coleta do ambiente. 768 KB deixam folga.
 */
const CHUNK_BYTES = 768 * 1024;
const MAX_ATTEMPTS = 3;

export function memdumpEnabled(): boolean {
  return env.SANDBOX_MEMDUMP_MAX_MB > 0;
}

const extractService = (): AnalysisService => ({
  name: 'extract',
  url: env.EXTRACT_URL,
  token: env.EXTRACT_TOKEN,
  timeoutS: env.EXTRACT_REQUEST_TIMEOUT_S,
});

// ------------------------------------------------------------------ comandos do guest

const encode = (script: string) => Buffer.from(script, 'utf16le').toString('base64');
/** Texto entre aspas simples. O PowerShell tambem aceita as tipograficas como fim do texto, e o nome
 * de um arquivo gravado pelo malware pode ter uma: todas dobram. */
export const psQuote = (text: string) =>
  `'${text.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`;
export const powershell = (script: string) => [
  'powershell.exe',
  '-NoProfile',
  '-NonInteractive',
  '-ExecutionPolicy',
  'Bypass',
  '-EncodedCommand',
  encode(script),
];

/**
 * MiniDump completo de um processo, com gzip. Flags: FullMemory (0x2), HandleData (0x4),
 * UnloadedModules (0x20), FullMemoryInfo (0x800) e ThreadInfo (0x1000). Saida numa linha:
 * DUMP_OK|tamanho|tamanho do gzip|sha256 do gzip|caminho, ou o motivo.
 */
export function memdumpCommand(pid: number, maxBytes: number): string[] {
  return powershell(
    [
      '# WIN_UPDATE_MEMDUMP',
      "$ErrorActionPreference = 'Stop'",
      `$target = ${pid}`,
      "$dir = Join-Path $env:TEMP 'deeplook-mem'",
      'New-Item -ItemType Directory -Force -Path $dir | Out-Null',
      '$p = Get-Process -Id $target -ErrorAction SilentlyContinue',
      "if (-not $p) { 'DUMP_SEM_PROCESSO'; exit 0 }",
      "Add-Type -TypeDefinition @'",
      'using System;',
      'using System.Runtime.InteropServices;',
      'using Microsoft.Win32.SafeHandles;',
      'public static class DeepLookDump {',
      '  [DllImport("dbghelp.dll", SetLastError = true)]',
      '  public static extern bool MiniDumpWriteDump(IntPtr process, uint pid, SafeFileHandle file, uint type, IntPtr e, IntPtr u, IntPtr c);',
      '}',
      "'@",
      '$raw = Join-Path $dir ("" + $target + ".dmp")',
      '$fs = [IO.File]::Create($raw)',
      '$ok = [DeepLookDump]::MiniDumpWriteDump($p.Handle, [uint32]$target, $fs.SafeFileHandle, 0x1826, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero)',
      '$err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()',
      '$fs.Close()',
      "if (-not $ok) { Remove-Item $raw -ErrorAction SilentlyContinue; 'DUMP_FALHOU|' + $err; exit 0 }",
      ...zipLines(maxBytes),
    ].join('\n'),
  );
}

/** O dump em $raw vira um .gz em $gz, e a linha DUMP_OK sai. */
const zipLines = (maxBytes: number) => [
  '$size = (Get-Item -LiteralPath $raw).Length',
  `if ($size -gt ${maxBytes}) { Remove-Item -LiteralPath $raw; 'DUMP_GRANDE|' + $size; exit 0 }`,
  '$gz = Join-Path $dir ("" + $target + ".dmp.gz")',
  '$in = [IO.File]::OpenRead($raw)',
  '$out = [IO.File]::Create($gz)',
  '$z = New-Object IO.Compression.GZipStream($out, [IO.Compression.CompressionLevel]::Optimal)',
  '$in.CopyTo($z)',
  '$z.Close(); $in.Close(); $out.Close()',
  'Remove-Item -LiteralPath $raw',
  '$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $gz).Hash.ToLower()',
  "'DUMP_OK|' + $size + '|' + (Get-Item $gz).Length + '|' + $hash + '|' + $gz",
];

/** Onde o Windows deixa o dump de um processo monitorado que terminou. */
const EXIT_DIR = 'C:\\ProgramData\\Microsoft\\Windows\\WER\\Exit';
const EXECUTABLE = /\.(exe|scr|com|pif)$/i;

/**
 * Pede ao Windows um dump completo da amostra no momento em que ela terminar: um programa que decifra a
 * carga, faz o que quer e sai em segundos nao espera o dump agendado. E o recurso "silent process exit"
 * do proprio Windows (o que o gflags liga), sem nada dentro da amostra. So vale para programas.
 */
export function exitDumpLines(image: string): string[] {
  if (!EXECUTABLE.test(image)) return [];
  return [
    'try {',
    `  $image = ${psQuote(image)}`,
    "  $nt = 'SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\'",
    "  $k = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey($nt + 'Image File Execution Options\\' + $image)",
    // FLG_MONITOR_SILENT_PROCESS_EXIT
    "  $k.SetValue('GlobalFlag', 0x200, 'DWord'); $k.Close()",
    "  $k = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey($nt + 'SilentProcessExit\\' + $image)",
    // LOCAL_DUMP, com as mesmas partes do MiniDumpWriteDump acima (sem as regioes, nao ha o que analisar).
    "  $k.SetValue('ReportingMode', 2, 'DWord'); $k.SetValue('DumpType', 0x1826, 'DWord')",
    `  $k.SetValue('LocalDumpFolder', '${EXIT_DIR}', 'String'); $k.Close()`,
    '} catch {}',
  ];
}

/**
 * O proximo dump de fim de processo ja escrito: EXIT|pid|imagem e a linha do dump, ou EXIT_NONE. O
 * Windows tambem guarda o de quem encerrou a amostra, na mesma pasta; esse nao interessa.
 */
export function exitDumpCommand(maxBytes: number): string[] {
  return powershell(
    [
      '# WIN_UPDATE_EXITDUMP',
      "$ErrorActionPreference = 'Stop'",
      `$file = Get-ChildItem -LiteralPath '${EXIT_DIR}' -Recurse -Filter *.dmp -ErrorAction SilentlyContinue | Where-Object { $_.Length -gt 0 -and $_.Directory.Name.StartsWith($_.BaseName) } | Sort-Object LastWriteTime | Select-Object -First 1`,
      "if (-not $file -or $file.BaseName -notmatch '^(.+)-\\(PID-(\\d+)\\)$') { 'EXIT_NONE'; exit 0 }",
      '$image = $Matches[1]; $target = $Matches[2]; $raw = $file.FullName',
      // Ainda sendo escrito: fica para a proxima.
      "try { [IO.File]::Open($raw, 'Open', 'Read', 'None').Close() } catch { 'EXIT_NONE'; exit 0 }",
      "$dir = Join-Path $env:TEMP 'deeplook-mem'",
      'New-Item -ItemType Directory -Force -Path $dir | Out-Null',
      "'EXIT|' + $target + '|' + $image",
      ...zipLines(maxBytes),
    ].join('\n'),
  );
}

/** Um pedaco do arquivo em Base64 (o deslocamento e o tamanho vao tambem num comentario). */
export function memReadCommand(path: string, offset: number, length: number): string[] {
  return powershell(
    [
      `# WIN_UPDATE_MEMREAD off=${offset} len=${length}`,
      `$f = [IO.File]::OpenRead(${psQuote(path)})`,
      `$f.Seek(${offset}, 'Begin') | Out-Null`,
      `$buf = New-Object byte[] ${length}`,
      '$n = 0',
      `while ($n -lt ${length}) { $r = $f.Read($buf, $n, ${length} - $n); if ($r -le 0) { break }; $n += $r }`,
      '$f.Close()',
      '[Convert]::ToBase64String($buf, 0, $n)',
    ].join('\n'),
  );
}

export function memCleanCommand(path: string): string[] {
  return powershell(
    [
      '# WIN_UPDATE_MEMCLEAN',
      `Remove-Item -LiteralPath ${psQuote(path)} -ErrorAction SilentlyContinue`,
    ].join('\n'),
  );
}

/** A linha DUMP_OK|... (ou o motivo de nao ter saido). */
export function parseDumpLine(
  out: string,
):
  | { ok: true; size: number; storedSize: number; sha256: string; path: string }
  | { ok: false; error: string } {
  const line = out.trim().split(/\r?\n/).at(-1) ?? '';
  const m = /^DUMP_OK\|(\d+)\|(\d+)\|([0-9a-f]{64})\|(.+)$/.exec(line);
  if (m) {
    return { ok: true, size: Number(m[1]), storedSize: Number(m[2]), sha256: m[3], path: m[4] };
  }
  if (line === 'DUMP_SEM_PROCESSO') return { ok: false, error: 'o processo já terminou' };
  const big = /^DUMP_GRANDE\|(\d+)/.exec(line);
  if (big) {
    return {
      ok: false,
      error: `dump de ${Math.round(Number(big[1]) / 1048576)} MB, acima do teto (SANDBOX_MEMDUMP_MAX_MB)`,
    };
  }
  const failed = /^DUMP_FALHOU\|(-?\d+)/.exec(line);
  if (failed) return { ok: false, error: `o MiniDumpWriteDump falhou (erro ${failed[1]})` };
  return { ok: false, error: 'resposta inesperada da VM ao tirar o dump' };
}

// ------------------------------------------------------------------ captura

/** Nunca despejados: o console (pode ser o do proprio agente, com o PID reaproveitado). */
const SKIP = new Set(['conhost.exe']);
/** Injetados que nao sao despejados: parar um processo critico do Windows derruba a VM. */
const CRITICAL = new Set([
  'csrss.exe',
  'lsass.exe',
  'services.exe',
  'smss.exe',
  'wininit.exe',
  'winlogon.exe',
]);

/**
 * Os processos da amostra vivos agora: pela arvore do Sysmon, conferidos na lista do agente pelo
 * nome e pelo pai (o Windows reaproveita PIDs: no teste real, o PID de um conhost da amostra ja era
 * o console do proprio agente, e o dump dele derrubou o qemu-ga). O da amostra vem primeiro, e
 * depois os injetados por ela.
 */
async function targets(
  session: { id: string; node: string; vmid: number },
  sampleName: string,
  only: number[] | undefined,
): Promise<{ pid: number; image: string | null; processGuid: string | null }[]> {
  const live = await guestProcesses(session.node, session.vmid, true);
  const alive = new Map(live.map((p) => [p.pid, { name: p.name.toLowerCase(), ppid: p.ppid }]));
  const tree = await sampleTree(session.id, sampleName);
  const found: { pid: number; image: string | null; processGuid: string | null; rank: number }[] =
    [];
  // Os que receberam codigo da amostra (injecao): e neles que a carga desempacotada costuma estar.
  // Podem ter nascido antes do Sysmon, sem evento 1: o PID e a imagem vem da propria injecao.
  for (const [processGuid, m] of tree.members) {
    const name = baseName(m.image);
    if (m.via !== 'injection' || m.pid === null || CRITICAL.has(name) || SKIP.has(name)) continue;
    if (alive.get(m.pid)?.name === name) {
      found.push({ pid: m.pid, image: m.image, processGuid, rank: 1 });
    }
  }
  if (tree.size) {
    const own = tree.guids().filter((g) => tree.members.get(g)?.via !== 'injection');
    const rows = await prisma.sandboxSysmonEvent.findMany({
      where: { sessionId: session.id, eventId: 1, processGuid: { in: own } },
      orderBy: { time: 'asc' },
      select: { image: true, processGuid: true, data: true },
    });
    for (const r of rows) {
      const d = r.data as Record<string, string | null>;
      const pid = Number(d.ProcessId);
      const parent = Number(d.ParentProcessId);
      const now = alive.get(pid);
      const name = baseName(r.image);
      if (!Number.isInteger(pid) || !now || now.name !== name || SKIP.has(name)) continue;
      // O mesmo pai que o Sysmon viu (quando os dois dizem).
      if (Number.isInteger(parent) && now.ppid !== null && now.ppid !== parent) continue;
      found.push({
        pid,
        image: r.image,
        processGuid: r.processGuid,
        rank: name === sampleName.toLowerCase() ? 0 : 2,
      });
    }
  } else {
    // Sem o Sysmon: o processo com o nome do arquivo da amostra.
    for (const p of live) {
      if (p.name.toLowerCase() === sampleName.toLowerCase()) {
        found.push({ pid: p.pid, image: p.name, processGuid: null, rank: 0 });
      }
    }
  }
  const unique = [...new Map(found.map((f) => [f.pid, f])).values()].sort(
    (a, b) => a.rank - b.rank,
  );
  return unique
    .filter((f) => !only || only.includes(f.pid))
    .slice(0, env.SANDBOX_MEMDUMP_MAX_PROCESSES)
    .map(({ pid, image, processGuid }) => ({ pid, image, processGuid }));
}

/** Le o arquivo do guest em pedacos e confere o SHA-256. */
export async function pull(
  session: { node: string; vmid: number },
  path: string,
  size: number,
  sha256: string,
  errors = {
    what: 'a leitura do dump',
    chunk: 'pedaço do dump com tamanho errado',
    hash: 'o dump chegou diferente do que a VM gravou (SHA-256)',
  },
  read = memReadCommand,
): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (let offset = 0; offset < size; offset += CHUNK_BYTES) {
    const length = Math.min(CHUNK_BYTES, size - offset);
    const out = await guestRun(
      session.node,
      session.vmid,
      read(path, offset, length),
      errors.what,
      { waitMs: memdumpTiming.chunkWaitMs },
    );
    const chunk = Buffer.from(out.replace(/\s+/g, ''), 'base64');
    if (chunk.length !== length) throw new Error(errors.chunk);
    parts.push(chunk);
  }
  const data = Buffer.concat(parts);
  if (createHash('sha256').update(data).digest('hex') !== sha256) {
    throw new Error(errors.hash);
  }
  return data;
}

const capturing = new Set<string>();

/**
 * Tira o dump dos processos da amostra de um ambiente no ar. Devolve quantos dumps comecaram (0 se
 * ja havia uma captura em andamento ou nenhum processo da amostra esta vivo). Nunca lanca: a falha
 * de cada processo fica na linha dele.
 */
export async function captureMemory(
  sessionId: string,
  /** So estes PIDs (um evento os apontou) e o que disparou o dump. */
  { pids, trigger }: { pids?: number[]; trigger?: string } = {},
): Promise<{ started: number; reason?: string }> {
  if (capturing.has(sessionId)) return { started: 0, reason: 'busy' };
  capturing.add(sessionId);
  try {
    const session = await prisma.sandboxSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        node: true,
        vmid: true,
        status: true,
        os: true,
        entryId: true,
        entry: { select: { originalFilename: true } },
      },
    });
    if (session && session.os !== 'windows') return { started: 0, reason: 'linux' };
    if (!session?.vmid || session.status !== 'RUNNING') return { started: 0, reason: 'stopped' };
    const vm = { id: session.id, node: session.node, vmid: session.vmid };
    let list: Awaited<ReturnType<typeof targets>>;
    let exits = 0;
    try {
      // O que ja terminou deixou o proprio dump.
      if (!pids) exits = await storeExits({ ...vm, entryId: session.entryId });
      list = await targets(vm, sampleFileName(session.entry), pids);
    } catch (err) {
      log.warn(`[memória] processos do ambiente ${sessionId}: ${reason(err)}`);
      return { started: 0, reason: 'agent' };
    }
    if (!list.length) {
      if (!exits) return { started: 0, reason: 'none' };
      wakeAnalysis();
      return { started: exits };
    }
    for (const t of list) {
      const row = await prisma.sandboxMemoryDump.create({
        data: { sessionId, pid: t.pid, image: t.image, processGuid: t.processGuid, trigger },
      });
      await captureOne(vm, session.entryId, row.id, t.pid).catch((err: unknown) =>
        failDump(row.id, err),
      );
    }
    wakeAnalysis();
    return { started: exits + list.length };
  } finally {
    capturing.delete(sessionId);
  }
}

/** Guarda os dumps que o Windows tirou quando a amostra terminou. Devolve quantos. */
async function storeExits(vm: {
  id: string;
  node: string;
  vmid: number;
  entryId: string;
}): Promise<number> {
  let stored = 0;
  while (stored < env.SANDBOX_MEMDUMP_MAX_PROCESSES) {
    const out = await guestRun(
      vm.node,
      vm.vmid,
      exitDumpCommand(env.SANDBOX_MEMDUMP_MAX_MB * 1024 * 1024),
      'o dump do fim do processo',
      { waitMs: memdumpTiming.dumpWaitMs },
    ).catch((err: unknown) => {
      // O que ja veio vale: a proxima rodada busca o resto.
      if (!stored) throw err;
      return '';
    });
    const m = /^EXIT\|(\d+)\|(.+?)\r?$/m.exec(out);
    if (!m) break;
    const pid = Number(m[1]);
    const born = await prisma.sandboxSysmonEvent.findMany({
      where: {
        sessionId: vm.id,
        eventId: 1,
        image: { endsWith: `\\${m[2]}`, mode: 'insensitive' },
      },
      orderBy: { time: 'desc' },
      select: { image: true, processGuid: true, data: true },
    });
    const own = born.find((e) => Number((e.data as Record<string, unknown>).ProcessId) === pid);
    const row = await prisma.sandboxMemoryDump.create({
      data: {
        sessionId: vm.id,
        pid,
        image: own?.image ?? m[2],
        processGuid: own?.processGuid ?? null,
        trigger: 'exit',
      },
    });
    await storeDump(vm, vm.entryId, row.id, out).catch((err: unknown) => failDump(row.id, err));
    stored += 1;
  }
  return stored;
}

/** Os dumps de fim de processo de um ambiente no ar, se ninguem esta tirando outro. */
export async function captureExits(sessionId: string): Promise<number> {
  if (capturing.has(sessionId)) return 0;
  capturing.add(sessionId);
  try {
    const s = await prisma.sandboxSession.findUnique({
      where: { id: sessionId },
      select: { id: true, node: true, vmid: true, status: true, os: true, entryId: true },
    });
    if (!s?.vmid || s.status !== 'RUNNING' || s.os !== 'windows') return 0;
    const stored = await storeExits({ ...s, vmid: s.vmid });
    if (stored) wakeAnalysis();
    return stored;
  } catch (err) {
    log.warn(`[memória] fim do processo no ambiente ${sessionId}: ${reason(err)}`);
    return 0;
  } finally {
    capturing.delete(sessionId);
  }
}

const failDump = (id: string, err: unknown) =>
  prisma.sandboxMemoryDump.update({
    where: { id },
    data: {
      status: 'FAILED',
      error: (agentBusy(err)
        ? 'o agente da VM não respondeu a tempo (VM ocupada)'
        : reason(err)
      ).slice(0, 300),
      finishedAt: new Date(),
    },
  });

async function captureOne(
  vm: { node: string; vmid: number },
  entryId: string,
  id: string,
  pid: number,
): Promise<void> {
  const out = await guestRun(
    vm.node,
    vm.vmid,
    memdumpCommand(pid, env.SANDBOX_MEMDUMP_MAX_MB * 1024 * 1024),
    'o dump de memória',
    { waitMs: memdumpTiming.dumpWaitMs },
  );
  await storeDump(vm, entryId, id, out);
}

/** Tira da VM o dump que a linha DUMP_OK anunciou e o guarda. */
async function storeDump(
  vm: { node: string; vmid: number },
  entryId: string,
  id: string,
  out: string,
): Promise<void> {
  const dump = parseDumpLine(out);
  if (!dump.ok) {
    await prisma.sandboxMemoryDump.update({
      where: { id },
      data: { status: 'FAILED', error: dump.error, finishedAt: new Date() },
    });
    return;
  }
  try {
    const data = await pull(vm, dump.path, dump.storedSize, dump.sha256);
    const key = `sandbox/${entryId}/memory/${id}.dmp.gz`;
    await s3.send(
      new PutObjectCommand({
        Bucket: env.S3_BUCKET,
        Key: key,
        Body: data,
        ContentType: 'application/gzip',
      }),
    );
    await prisma.sandboxMemoryDump.update({
      where: { id },
      data: {
        status: 'STORED',
        storageKey: key,
        size: BigInt(dump.size),
        storedSize: BigInt(dump.storedSize),
        sha256: dump.sha256,
        storedAt: new Date(),
      },
    });
  } finally {
    // O .gz sai da VM mesmo se a leitura falhar (o disco do clone e pequeno).
    await guestRun(vm.node, vm.vmid, memCleanCommand(dump.path), 'a limpeza do dump').catch(
      () => undefined,
    );
  }
}

// ------------------------------------------------------------------ analise (servico extract)

const text = (max: number) => z.string().max(max);
const regionSchema = z.object({
  base: text(20),
  size: z.number().int().nonnegative(),
  protect: text(10),
  allocationProtect: text(20).optional(),
  kind: z.enum(['pe', 'code']),
  entropy: z.number(),
  head: text(64),
  sha256: text(64),
  carved: text(64).optional(),
  matches: z
    .array(z.object({ rule: text(200).nullable(), family: text(200).nullable() }))
    .max(200)
    .optional(),
  configs: z
    .array(z.object({ family: text(200), config: z.unknown() }))
    .max(50)
    .optional(),
  errors: z
    .array(z.object({ family: text(200), error: text(300).nullable() }))
    .max(50)
    .optional(),
});
export const memdumpResultSchema = z.object({
  ok: z.literal(true),
  arch: text(40).nullable().optional(),
  modules: z.number().int().nonnegative(),
  mainModule: text(300).nullable().optional(),
  regionsTotal: z.number().int().nonnegative(),
  privateScanned: z.number().int().nonnegative(),
  privateExecutable: z.number().int().nonnegative(),
  regions: z.array(regionSchema).max(200),
  carved: z
    .array(z.object({ base: text(20), sha256: text(64), size: z.number().int(), data: z.string() }))
    .max(20),
  urls: z.array(text(400)).max(300),
});
export type MemdumpResult = Omit<z.infer<typeof memdumpResultSchema>, 'carved' | 'ok'>;

let worker: Promise<void> | null = null;
/** O log do Fastify, para a criacao das amostras filhas (o mesmo do envio). */
let entryLog = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
  child: () => entryLog,
} as unknown as FastifyBaseLogger;

function wakeAnalysis(): void {
  if (worker || !env.EXTRACT_URL || !env.EXTRACT_TOKEN) return;
  worker = drain()
    .catch((err: unknown) => log.warn(`[memória] a fila parou: ${reason(err)}`))
    .finally(() => (worker = null));
}

/** Para os testes: espera a analise dos dumps acabar. */
export async function memdumpIdle(): Promise<void> {
  while (worker) await worker;
}

async function drain(): Promise<void> {
  for (;;) {
    // Fila pausada pelo Monitoramento: o que esta em andamento termina, nada novo comeca.
    if (isQueuePaused('memdump')) return;
    const next = await prisma.sandboxMemoryDump.findFirst({
      where: { status: 'STORED', attempts: { lt: MAX_ATTEMPTS } },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    if (!next) return;
    const taken = await prisma.sandboxMemoryDump.updateMany({
      where: { id: next.id, status: 'STORED' },
      data: { status: 'ANALYZING', attempts: { increment: 1 } },
    });
    if (!taken.count) continue;
    const run = startJob('memdump', next.id);
    await analyze(next.id, run.signal)
      .catch(async (err: unknown) => {
        log.warn(`[memória] análise do dump ${next.id}: ${reason(err)}`);
        await prisma.sandboxMemoryDump.update({
          where: { id: next.id },
          data: { status: 'FAILED', error: 'falha interna na análise', finishedAt: new Date() },
        });
      })
      .finally(() => run.done());
  }
}

async function analyze(id: string, signal: AbortSignal): Promise<void> {
  const dump = await prisma.sandboxMemoryDump.findUniqueOrThrow({
    where: { id },
    select: {
      storageKey: true,
      attempts: true,
      image: true,
      pid: true,
      session: { select: { entryId: true, entry: { select: { ownerId: true, title: true } } } },
    },
  });
  const fail = (error: string) =>
    prisma.sandboxMemoryDump.update({
      where: { id },
      data: { status: 'FAILED', error: error.slice(0, 300), finishedAt: new Date() },
    });
  const obj = await s3
    .send(new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: dump.storageKey! }))
    .catch(() => null);
  if (!obj?.Body) return void (await fail('o dump não está mais no armazenamento'));
  const data = await obj.Body.transformToByteArray();
  const service = extractService();
  let res: Response;
  try {
    res = await requestAnalysis(service, data, {
      signal,
      waitMs: memdumpTiming.serviceWaitMs,
      retryEveryMs: memdumpTiming.retryEveryMs,
      path: '/memdump',
    });
  } catch (err) {
    if (signal.aborted) return void (await fail(CANCELLED_REASON));
    const why = requestFailure(service, err);
    if (dump.attempts < MAX_ATTEMPTS) {
      await prisma.sandboxMemoryDump.update({
        where: { id },
        data: { status: 'STORED', error: why },
      });
    } else await fail(why);
    return;
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !body || body.ok !== true) {
    const error =
      body && typeof body.error === 'string' ? body.error : `o serviço respondeu ${res.status}`;
    return void (await fail(error));
  }
  const parsed = memdumpResultSchema.safeParse(body);
  if (!parsed.success) return void (await fail('resposta do serviço em formato inesperado'));
  const { carved, ok: _ok, ...result } = parsed.data;

  // Os PEs achados viram amostras filhas (mesmo caminho do desempacotador): YARA, capa,
  // emulacao e configuracao rodam neles sozinhos.
  const children: { entryId: string; sha256: string; base: string }[] = [];
  const name = dump.image?.split(/[\\/]/).pop() ?? `pid-${dump.pid}`;
  for (const pe of carved) {
    const buffer = Buffer.from(pe.data, 'base64');
    if (createHash('sha256').update(buffer).digest('hex') !== pe.sha256) continue;
    try {
      const { entry } = await createFileEntry(
        { log: entryLog },
        dump.session.entry.ownerId,
        {
          buffer,
          filename: `${name}-${pe.base}.bin`,
          mimetype: 'application/octet-stream',
          title: `${name} (memória, ${pe.base})`,
          description: `PE achado na memória do processo ${name} (PID ${dump.pid}), região ${pe.base}, no sandbox de "${dump.session.entry.title}".`,
          tags: [],
          parentEntryId: dump.session.entryId,
          autoSandbox: false,
        },
        { remaining: null },
        1,
      );
      children.push({ entryId: entry.id, sha256: pe.sha256, base: pe.base });
    } catch (err) {
      log.warn(`[memória] amostra filha do dump ${id}: ${reason(err)}`);
    }
  }
  await prisma.sandboxMemoryDump.update({
    where: { id },
    data: {
      status: 'DONE',
      error: null,
      result: result as unknown as Prisma.InputJsonValue,
      children: children as unknown as Prisma.InputJsonValue,
      finishedAt: new Date(),
    },
  });
}

// ------------------------------------------------------------------ agendamento

let timer: NodeJS.Timeout | null = null;

/** Uma rodada: as capturas agendadas (depois da execucao automatica) e a fila de analise. */
export async function memdumpTick(now = new Date()): Promise<void> {
  const due = await prisma.sandboxSession.findMany({
    where: { status: 'RUNNING', memoryDumpAt: { lte: now } },
    select: { id: true },
  });
  for (const s of due) {
    // Um dump disparado por injecao em andamento: este espera a proxima rodada.
    if (capturing.has(s.id)) continue;
    // Uma vez so: a data sai antes de capturar (sem processo vivo, nao tenta de novo sozinha).
    await prisma.sandboxSession.update({ where: { id: s.id }, data: { memoryDumpAt: null } });
    const r = await captureMemory(s.id);
    if (!r.started) log.info(`[memória] ambiente ${s.id}: nada capturado (${r.reason})`);
  }
  wakeAnalysis();
}

/** Liga o agendamento. Captura interrompida falha; analise interrompida volta para a fila. */
export async function startMemdump(appLog?: FastifyBaseLogger): Promise<void> {
  if (appLog) entryLog = appLog;
  await prisma.sandboxMemoryDump.updateMany({
    where: { status: 'CAPTURING' },
    data: { status: 'FAILED', error: 'interrompida (a API reiniciou)', finishedAt: new Date() },
  });
  await prisma.sandboxMemoryDump.updateMany({
    where: { status: 'ANALYZING' },
    data: { status: 'STORED' },
  });
  if (!timer) {
    timer = setInterval(
      () => void memdumpTick().catch((err: unknown) => log.warn(`[memória] ${reason(err)}`)),
      memdumpTiming.tickMs,
    );
    timer.unref();
  }
  registerQueueWaker('memdump', wakeAnalysis);
  wakeAnalysis();
}

/** Chaves dos dumps de uma amostra (a lixeira apaga junto). */
export async function memdumpKeysOf(entryId: string): Promise<string[]> {
  const rows = await prisma.sandboxMemoryDump.findMany({
    where: { session: { entryId }, storageKey: { not: null } },
    select: { storageKey: true },
  });
  return rows.map((r) => r.storageKey!);
}

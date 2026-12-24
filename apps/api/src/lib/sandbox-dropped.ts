import type { FastifyBaseLogger } from 'fastify';

import { env } from '../env';
import { log, reason } from './log';
import { prisma } from './prisma';
import { sampleTree } from './sample-tree';
import { sampleFileName } from './sandbox';
import { agentBusy, guestRun } from './sandbox-artifacts';
import { sandboxChild, setChildLogger } from './sandbox-children';
import { linuxDropStatCommand, linuxReadCommand } from './sandbox-linux';
import { memdumpTiming, memReadCommand, powershell, psQuote, pull } from './sandbox-memdump';

/**
 * Arquivos que a amostra gravou na VM (evento 11 do Sysmon), recuperados como amostras filhas: o
 * segundo estagio costuma existir so ali, e a VM e destruida no fim. Cada um passa pela analise de
 * qualquer envio (estatica, YARA, capa, configuracao de familia).
 *
 * Os bytes saem pelo agente em pedacos, como o dump de memoria. So a VM descartavel e lida, e nada
 * e executado. Roda uma vez, algum tempo depois da execucao automatica, e quando o analista pedir.
 */

const TICK_MS = 10_000;

export const droppedEnabled = (): boolean => env.SANDBOX_DROPPED_MAX_FILES > 0;

const PROGRAM =
  /\.(exe|dll|scr|com|pif|sys|cpl|ocx|ps1|psm1|bat|cmd|vbs|vbe|js|jse|wsf|hta|msi|jar|py|lnk)$/i;
const CONTAINER = /\.(zip|7z|rar|cab|iso|img|vhdx?|docm|xlsm|xll|one|chm)$/i;
/** Codigo e configuracao que uma amostra de Linux costuma deixar. */
const UNIX_CODE =
  /\.(sh|elf|so|ko|py|pl|php|service|timer|run|dex|apk|jar)(?:\.\d+)*$|^\/(?:etc\/(?:cron|init\.d|rc|ld\.so\.preload|profile|systemd)|var\/spool\/cron|(?:usr\/)?(?:local\/)?s?bin\/|dev\/shm\/|(?:var\/)?tmp\/(?:.*\/)?\.)|\/\.ssh\/|\/\.?(?:bashrc|profile)$/i;
const UNIX_NOISE = /^\/(?:proc|sys|run|var\/(?:log|lib|cache))\//;
const DATA = /\.(bin|dat|tmp|log|cfg|ini|json|xml|txt|sqlite|db)$|[\\/][^.\\/]+$/i;
/** Ruido que o proprio Windows grava em nome do processo. */
const NOISE =
  /__PSScriptPolicyTest_|\\Windows\\(Prefetch|Logs|appcompat|ServiceProfiles)\\|\\(INetCache|Explorer\\thumbcache|CLR_v[\d.]+)|\\(Edge|Chrome)\\User Data\\|\\Mozilla\\Firefox\\Profiles\\|\\StartupProfileData|\.pf$/i;

/**
 * Os arquivos que valem buscar, do mais para o menos provavel de ser codigo: programas e scripts,
 * pacotes e documentos com macro, e dados sem formato claro. Um ransomware grava milhares de
 * arquivos: os do usuario, cifrados, nao entram.
 */
export function pickDropped(
  events: { path: string; image: string | null }[],
  max: number,
): { path: string; image: string | null }[] {
  const seen = new Set<string>();
  const rank = (path: string) =>
    PROGRAM.test(path) || (path.startsWith('/') && UNIX_CODE.test(path))
      ? 0
      : CONTAINER.test(path)
        ? 1
        : DATA.test(path)
          ? 2
          : 3;
  return events
    .filter(({ path }) => {
      // So o Windows ignora maiusculas.
      const key = path.startsWith('/') ? path : path.toLowerCase();
      if (!/^(?:[A-Z]:\\|\/)/i.test(path) || seen.has(key)) return false;
      if (NOISE.test(path) || UNIX_NOISE.test(path)) return false;
      seen.add(key);
      return rank(path) < 3;
    })
    .map((e, i) => ({ e, i, rank: rank(e.path) }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .slice(0, max)
    .map(({ e }) => e);
}

/** Tamanho e SHA-256 do arquivo: DROP_OK|tamanho|sha256, ou o motivo. */
export function dropStatCommand(path: string, maxBytes: number): string[] {
  return powershell(
    [
      '# WIN_UPDATE_DROPSTAT',
      '$ErrorActionPreference = "Stop"',
      `$f = Get-Item -Force -LiteralPath ${psQuote(path)} -ErrorAction SilentlyContinue`,
      "if (-not $f -or $f.PSIsContainer) { 'DROP_SUMIU'; exit 0 }",
      `if ($f.Length -gt ${maxBytes}) { 'DROP_GRANDE|' + $f.Length; exit 0 }`,
      "try { $h = (Get-FileHash -Algorithm SHA256 -LiteralPath $f.FullName).Hash.ToLower() } catch { 'DROP_NEGADO'; exit 0 }",
      "'DROP_OK|' + $f.Length + '|' + $h",
    ].join('\n'),
  );
}

export function parseDropLine(
  out: string,
): { ok: true; size: number; sha256: string } | { ok: false; error: string } {
  const line = out.trim().split(/\r?\n/).at(-1) ?? '';
  const m = /^DROP_OK\|(\d+)\|([0-9a-f]{64})$/.exec(line);
  if (m) {
    const size = Number(m[1]);
    return size ? { ok: true, size, sha256: m[2] } : { ok: false, error: 'arquivo vazio' };
  }
  if (line === 'DROP_SUMIU') return { ok: false, error: 'o arquivo não existe mais na VM' };
  if (line === 'DROP_NEGADO') return { ok: false, error: 'a VM não deixou ler o arquivo' };
  const big = /^DROP_GRANDE\|(\d+)$/.exec(line);
  if (big) {
    const mb = Math.round(Number(big[1]) / 1048576);
    return { ok: false, error: `arquivo de ${mb} MB, acima do teto (SANDBOX_DROPPED_MAX_MB)` };
  }
  return { ok: false, error: 'resposta inesperada da VM ao ler o arquivo' };
}

const recovering = new Set<string>();
export const droppedBusy = (sessionId: string): boolean => recovering.has(sessionId);

/**
 * Recupera os arquivos de um ambiente no ar e devolve quantos viraram amostra filha. Repetido, um
 * arquivo que a amostra reescreveu entra de novo; o que nao mudou nem e baixado. A falha de cada
 * arquivo fica na linha dele, menos quando ele ja tinha sido recuperado (apagado depois).
 */
export async function recoverDropped(sessionId: string): Promise<number> {
  if (!droppedEnabled() || recovering.has(sessionId)) return 0;
  recovering.add(sessionId);
  try {
    const session = await prisma.sandboxSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        node: true,
        vmid: true,
        status: true,
        os: true,
        entry: {
          select: { id: true, title: true, ownerId: true, sha256: true, originalFilename: true },
        },
        droppedFiles: { select: { path: true, childEntryId: true } },
      },
    });
    if (!session?.vmid || session.status !== 'RUNNING') return 0;
    const vm = { node: session.node, vmid: session.vmid };
    const tree = await sampleTree(sessionId, sampleFileName(session.entry));
    if (!tree.size) return 0;
    const events = await prisma.sandboxSysmonEvent.findMany({
      where: { sessionId, eventId: 11, ...tree.where() },
      orderBy: { time: 'asc' },
      select: { image: true, data: true },
    });
    const done = new Set(session.droppedFiles.filter((f) => f.childEntryId).map((f) => f.path));
    const files = pickDropped(
      events.map((e) => ({
        path: String((e.data as Record<string, unknown>).TargetFilename ?? ''),
        image: e.image,
      })),
      env.SANDBOX_DROPPED_MAX_FILES,
    );
    let created = 0;
    for (const file of files) {
      const result = await recoverOne(vm, session.entry, file, session.os !== 'windows').catch(
        (err: unknown) => ({
          size: null,
          sha256: null,
          childEntryId: null,
          error: (agentBusy(err)
            ? 'o agente da VM não respondeu a tempo (VM ocupada)'
            : reason(err)
          ).slice(0, 300),
        }),
      );
      if (result.childEntryId) created += 1;
      else if (done.has(file.path)) continue;
      const data = { ...result, image: file.image };
      await prisma.sandboxDroppedFile.upsert({
        where: { sessionId_path: { sessionId, path: file.path } },
        create: { sessionId, path: file.path, ...data },
        update: data,
      });
    }
    return created;
  } finally {
    recovering.delete(sessionId);
  }
}

async function recoverOne(
  vm: { node: string; vmid: number },
  sample: { id: string; title: string; ownerId: string; sha256: string | null },
  file: { path: string; image: string | null },
  linux: boolean,
): Promise<{
  size: number | null;
  sha256: string | null;
  childEntryId: string | null;
  error: string | null;
}> {
  const out = await guestRun(
    vm.node,
    vm.vmid,
    (linux ? linuxDropStatCommand : dropStatCommand)(
      file.path,
      env.SANDBOX_DROPPED_MAX_MB * 1024 * 1024,
    ),
    'a conferência do arquivo gravado',
    { waitMs: memdumpTiming.chunkWaitMs },
  );
  const stat = parseDropLine(out);
  if (!stat.ok) return { size: null, sha256: null, childEntryId: null, error: stat.error };
  const { size, sha256 } = stat;
  if (sha256 === sample.sha256) {
    return { size, sha256, childEntryId: null, error: 'é uma cópia da própria amostra' };
  }
  const name = file.path.split(/[\\/]/).pop() || 'arquivo.bin';
  const childEntryId = await sandboxChild(
    sample,
    {
      sha256,
      name,
      title: `${name} (gravado no sandbox)`,
      description: `Arquivo gravado em ${file.path} pela execução de "${sample.title}" no sandbox.`,
    },
    () =>
      pull(
        vm,
        file.path,
        size,
        sha256,
        {
          what: 'a leitura do arquivo gravado',
          chunk: 'o arquivo mudou durante a leitura',
          hash: 'o arquivo mudou durante a leitura',
        },
        linux ? linuxReadCommand : memReadCommand,
      ),
  );
  return { size, sha256, childEntryId, error: null };
}

/** Uma rodada: os ambientes com a recuperacao marcada para agora. */
export async function droppedTick(now = new Date()): Promise<void> {
  const due = await prisma.sandboxSession.findMany({
    where: {
      status: 'RUNNING',
      droppedFilesAt: { lte: now },
      // O dump de memoria primeiro: os dois disputariam o agente da VM.
      memoryDumpAt: null,
      memoryDumps: { none: { status: 'CAPTURING' } },
    },
    select: { id: true },
  });
  for (const s of due) {
    // Uma vez so: a data sai antes. Depois, o analista pede de novo se quiser.
    await prisma.sandboxSession.update({ where: { id: s.id }, data: { droppedFilesAt: null } });
    const n = await recoverDropped(s.id);
    if (n) log.info(`[arquivos] ambiente ${s.id}: ${n} arquivo(s) recuperado(s)`);
  }
}

let timer: NodeJS.Timeout | null = null;
let ticking = false;

export function startDropped(appLog?: FastifyBaseLogger): void {
  if (appLog) setChildLogger(appLog);
  if (timer) return;
  timer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    void droppedTick()
      .catch((err: unknown) => log.warn(`[arquivos] ${reason(err)}`))
      .finally(() => (ticking = false));
  }, TICK_MS);
  timer.unref();
}

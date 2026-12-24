import { Prisma } from '../generated/prisma/client';
import { prisma } from './prisma';

/**
 * Os processos da amostra numa execucao do sandbox. A arvore de pai e filho (ParentProcessGuid) nao
 * basta: um malware que injeta codigo no explorer, cria uma tarefa agendada ou pede ao WMI que abra
 * um programa sai dela, e o que ele fez depois parecia ruido do Windows. Aqui entram tambem os
 * processos ligados a amostra por outra evidencia do Sysmon, cada um com o motivo:
 *
 *  - `sample`: o nome do arquivo da amostra esta na imagem ou na linha de comando;
 *  - `child`: aberto por um processo da amostra;
 *  - `injection`: recebeu uma thread remota de um processo da amostra (evento 8);
 *  - `dropped`: roda um arquivo que a amostra gravou (evento 11), aberto por qualquer um;
 *  - `command`: o agendador, o servico ou o WMI rodou um comando que a amostra registrou;
 *  - `wmi`: aberto pelo WmiPrvSE depois que a amostra comecou (Win32_Process.Create);
 *  - `msi`: o servico do Windows Installer que atende o .msi da amostra.
 *
 * Um processo injetado ja existia antes: so conta a partir da injecao (`since`), senao tudo o que o
 * explorer fez desde o boot viraria comportamento da amostra.
 */

export type SampleVia = 'sample' | 'child' | 'injection' | 'dropped' | 'command' | 'wmi' | 'msi';

export interface SampleMember {
  via: SampleVia;
  /** So conta a partir daqui (relogio da VM); null = desde o inicio do processo. */
  since: Date | null;
  image: string | null;
  pid: number | null;
  /** O processo da amostra que o ligou (a imagem), quando ha um. */
  by: string | null;
  /** Quando foi ligado a amostra (relogio da VM). */
  at: Date;
}

/** Os processos da amostra, com a hora a partir da qual cada um conta. */
export class SampleTree {
  constructor(readonly members: ReadonlyMap<string, SampleMember> = new Map()) {}

  get size(): number {
    return this.members.size;
  }

  guids(): string[] {
    return [...this.members.keys()];
  }

  /** O processo e da amostra (com `time`, se ja era naquela hora do relogio da VM)? */
  has(guid: string | null | undefined, time?: Date): boolean {
    const m = guid ? this.members.get(guid) : undefined;
    return Boolean(m && (!m.since || !time || time >= m.since));
  }

  private split() {
    const always: string[] = [];
    const later: { guid: string; since: Date }[] = [];
    for (const [guid, m] of this.members) {
      if (m.since) later.push({ guid, since: m.since });
      else always.push(guid);
    }
    return { always, later };
  }

  /** O filtro do Prisma: so os eventos dos processos da amostra. */
  where(): Prisma.SandboxSysmonEventWhereInput {
    const { always, later } = this.split();
    return {
      OR: [
        { processGuid: { in: always } },
        ...later.map(({ guid, since }) => ({ processGuid: guid, time: { gte: since } })),
      ],
    };
  }

  /** O mesmo filtro em SQL, sobre o evento `e`. */
  sql(): Prisma.Sql {
    const { always, later } = this.split();
    const parts = later.map(
      ({ guid, since }) => Prisma.sql`(e."processGuid" = ${guid} AND e."time" >= ${since})`,
    );
    if (always.length) parts.unshift(Prisma.sql`e."processGuid" IN (${Prisma.join(always)})`);
    return parts.length ? Prisma.sql`(${Prisma.join(parts, ' OR ')})` : Prisma.sql`FALSE`;
  }

  /** Os ligados por algo alem do nome e do parentesco: a tela diz por que eles entraram. */
  linked(): SampleMember[] {
    return [...this.members.values()]
      .filter((m) => m.via !== 'sample' && m.via !== 'child')
      .sort((a, b) => a.at.getTime() - b.at.getTime());
  }
}

/** Um evento do Sysmon como a montagem da arvore o usa. */
export interface TreeEvent {
  eventId: number;
  time: Date;
  data: Record<string, string | null>;
}

export const baseName = (path: string | null | undefined): string =>
  (path?.split(/[\\/]/).pop() ?? '').toLowerCase();

const pidOf = (v: string | null | undefined): number | null => {
  const n = v ? Number(v) : NaN;
  return Number.isInteger(n) ? n : null;
};

/** Extensoes que outro programa executa (wscript x.vbs, regsvr32 x.dll): valem na linha de comando. */
const RUNNABLE =
  /\.(exe|dll|scr|com|bat|cmd|ps1|vbs|vbe|js|jse|wsf|hta|msi|lnk|jar|py|pyw|cpl|ocx|au3|sct|inf|sh|bash|elf|pl)$/;
/** Quem abre o que foi agendado, registrado como servico ou pedido ao WMI. */
const BROKERS = new Set([
  'svchost.exe',
  'services.exe',
  'taskeng.exe',
  'taskhostw.exe',
  'wmiprvse.exe',
]);
/** O comando que registra a execucao para depois. */
const REGISTERS =
  /\b(schtasks|sc|at|wmic)(\.exe)?\b|scheduledtask|schedule\.service|new-service|win32_process|(invoke|set)-(cim|wmi)/;
/** Filhos do WmiPrvSE que sao do proprio Windows. */
const WMI_NOISE = new Set(['werfault.exe', 'wmiprvse.exe', 'mofcomp.exe', 'conhost.exe']);

/** Texto de comando comparavel: sem aspas, com um espaco so, em minusculas. */
const plain = (cmd: string) =>
  cmd
    .toLowerCase()
    .replace(/\\?["']/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * O comando `cmd` foi registrado pela linha de comando `by`? O agendador troca `powershell` pelo
 * caminho completo, entao o programa e comparado pelo nome e os argumentos, inteiros.
 */
export function registeredBy(cmd: string, by: string): boolean {
  const from = plain(by);
  if (!REGISTERS.test(from)) return false;
  const m = /^\s*(?:"([^"]+)"|(\S+))\s*(.*)$/s.exec(cmd);
  if (!m) return false;
  const exe = baseName(m[1] ?? m[2]);
  const args = plain(m[3]);
  const name = exe.replace(/\.exe$/, '');
  if (!name) return false;
  // Sem argumentos (ou curtos demais para identificar), o nome tem de vir com a extensao.
  return args.length >= 6
    ? from.includes(name) && from.includes(args)
    : from.includes(`${name}.exe`);
}

/** Quem executa um script no Linux: o arquivo e o primeiro argumento que nao e opcao. */
const UNIX_RUNNER =
  /^(?:(?:ba|da|z|k|a)?sh|busybox|env|nohup|sudo|setsid|python[\d.]*|perl[\d.]*|php[\d.]*|node|ruby[\d.]*|qemu-\w+-static)$/;

/** A linha de comando (Linux) executa este arquivo? `sh -c /dev/shm/.x voltei` sim; `cat /tmp/x` nao. */
export function unixRuns(cmd: string, path: string): boolean {
  for (const word of plain(cmd).split(' ')) {
    if (word === path) return true;
    if (!word.startsWith('-') && !UNIX_RUNNER.test(baseName(word))) return false;
  }
  return false;
}

/** O nome da amostra esta no processo? No Linux ele costuma ser curto ("bot", "x"): so o caminho. */
function names(image: string, cmd: string, needle: string): boolean {
  if (!image.startsWith('/')) return `${image}\n${cmd}`.includes(needle);
  const paths = [image, ...cmd.split(/[\s"';|&()]+/)];
  return paths.some((p) => p.endsWith(`/${needle}`) && !/^\/(?:usr\/)?(?:local\/)?s?bin\//.test(p));
}

/**
 * Monta os processos da amostra a partir dos eventos 1, 8 e 11 (os outros sao ignorados). Num link
 * (`browser`), tambem da rede (3 e 22): o Sysmon nao registra os ajudantes do navegador, e e um deles
 * que fala com o site.
 */
export function buildSampleTree(
  events: TreeEvent[],
  sampleName: string,
  browser = false,
): SampleTree {
  const members = new Map<string, SampleMember>();
  const needle = sampleName.toLowerCase();
  if (!needle) return new SampleTree();
  const sorted = [...events].sort((a, b) => a.time.getTime() - b.time.getTime());
  const procs = sorted.filter((e) => e.eventId === 1 && e.data.ProcessGuid);
  const threads = sorted.filter((e) => e.eventId === 8 && e.data.TargetProcessGuid);
  const files = sorted.filter((e) => e.eventId === 11 && e.data.TargetFilename);

  const active = (guid: string | null | undefined, time: Date) => {
    const m = guid ? members.get(guid) : undefined;
    return m && (!m.since || time >= m.since) ? m : undefined;
  };
  /** Poe o processo, ou melhora o que ja esta (de "desde a injecao" para "desde o inicio"). */
  const add = (guid: string, m: SampleMember): boolean => {
    const old = members.get(guid);
    if (old && (!old.since || (m.since && m.since >= old.since))) return false;
    members.set(guid, m);
    return true;
  };
  const member = (p: TreeEvent, via: SampleVia, by: string | null): SampleMember => ({
    via,
    since: null,
    image: p.data.Image,
    pid: pidOf(p.data.ProcessId),
    by,
    at: p.time,
  });

  for (const p of procs) {
    // O lancador do monitor de API (lib/api-monitor.ts) leva o nome da amostra, mas nao e ela.
    if (/^wcm(?:32|64)\.exe$/.test(baseName(p.data.Image))) continue;
    const [image, cmd] = [p.data.Image, p.data.CommandLine].map((x) => (x ?? '').toLowerCase());
    if (names(image, cmd, needle)) add(p.data.ProcessGuid!, member(p, 'sample', null));
  }
  if (!members.size) return new SampleTree();
  const start = procs.find((p) => members.has(p.data.ProcessGuid!))!.time;
  if (browser) {
    const opened = new Set([...members.values()].map((m) => m.image?.toLowerCase()));
    for (const e of sorted) {
      if ((e.eventId !== 3 && e.eventId !== 22) || !e.data.ProcessGuid || e.time < start) continue;
      if (members.has(e.data.ProcessGuid) || !opened.has(e.data.Image?.toLowerCase())) continue;
      members.set(e.data.ProcessGuid, member(e, 'child', e.data.Image));
    }
  }

  /** Por que o processo e da amostra, com o que se sabe ate aqui (null = nao e). */
  const link = (
    p: TreeEvent,
    dropped: Map<string, { time: Date; by: string | null }>,
    own: TreeEvent[],
  ): SampleMember | null => {
    const d = p.data;
    const parent = active(d.ParentProcessGuid, p.time);
    if (parent) return member(p, 'child', parent.image);
    const cmd = (d.CommandLine ?? '').toLowerCase();
    const image = dropped.get((d.Image ?? '').toLowerCase());
    if (image && image.time <= p.time) return member(p, 'dropped', image.by);
    for (const [path, f] of dropped) {
      const runs = path.startsWith('/')
        ? unixRuns(cmd, path)
        : RUNNABLE.test(path) && cmd.includes(path);
      if (f.time <= p.time && runs) {
        return member(p, 'dropped', f.by);
      }
    }
    const opener = baseName(d.ParentImage);
    if (!BROKERS.has(opener) || p.time < start) return null;
    const by = own.find((o) => o.time <= p.time && registeredBy(cmd, o.data.CommandLine ?? ''));
    if (by) return member(p, 'command', by.data.Image);
    const name = baseName(d.Image);
    if (opener === 'wmiprvse.exe' && !WMI_NOISE.has(name)) return member(p, 'wmi', null);
    if (opener === 'services.exe' && name === 'msiexec.exe') {
      const msi = own.find((o) => o.time <= p.time && baseName(o.data.Image) === name);
      if (msi) return member(p, 'msi', msi.data.Image);
    }
    return null;
  };

  // Ate parar de crescer: cada processo novo pode ter aberto, gravado ou injetado outros (e um
  // filho guardado antes do pai, na mesma hora, tambem entra).
  for (let grew = true; grew;) {
    grew = false;
    for (const t of threads) {
      const guid = t.data.TargetProcessGuid!;
      const source = active(t.data.SourceProcessGuid, t.time);
      if (!source || guid === t.data.SourceProcessGuid) continue;
      const injected: SampleMember = {
        via: 'injection',
        since: t.time,
        image: t.data.TargetImage ?? null,
        pid: pidOf(t.data.TargetProcessId),
        by: source.image,
        at: t.time,
      };
      if (add(guid, injected)) grew = true;
    }
    const dropped = new Map<string, { time: Date; by: string | null }>();
    for (const f of files) {
      const path = f.data.TargetFilename!.toLowerCase();
      const by = active(f.data.ProcessGuid, f.time);
      if (by && !dropped.has(path)) dropped.set(path, { time: f.time, by: by.image });
    }
    const own = procs.filter((p) => members.has(p.data.ProcessGuid!));
    for (const p of procs) {
      const guid = p.data.ProcessGuid!;
      if (members.get(guid)?.since === null) continue;
      const found = link(p, dropped, own);
      if (found && add(guid, found)) grew = true;
    }
  }
  return new SampleTree(members);
}

/** O endereco como vai para o navegador: normalizado, sem aspas nem espacos. */
export const openedUrl = (url: string): string => {
  try {
    return new URL(url).href;
  } catch {
    return encodeURI(url);
  }
};

/** Os processos da amostra num ambiente guardado (vazia se ela nao aparece no Sysmon). */
export async function sampleTree(sessionId: string, fileName: string): Promise<SampleTree> {
  // Um link: a amostra e o navegador que o abriu, com o endereco na linha de comando.
  const session = await prisma.sandboxSession.findUnique({
    where: { id: sessionId },
    select: { os: true, autoRunUser: true, entry: { select: { url: true } } },
  });
  const sampleName = session?.entry.url
    ? openedUrl(session.entry.url).slice(0, 300)
    : // No Android, o processo tem o nome do pacote, que a instalacao informou.
      session?.os === 'android'
      ? (session.autoRunUser ?? '')
      : fileName;
  const read = async (where: Prisma.SandboxSysmonEventWhereInput): Promise<TreeEvent[]> => {
    const rows = await prisma.sandboxSysmonEvent.findMany({
      where: { sessionId, ...where },
      orderBy: { time: 'asc' },
      select: { eventId: true, time: true, processGuid: true, parentGuid: true, data: true },
    });
    return rows.map((r) => ({
      eventId: r.eventId,
      time: r.time,
      data: {
        ...(r.data as TreeEvent['data']),
        // Os GUIDs valem pelas colunas, as mesmas do filtro dos eventos (SampleTree.where).
        ...(r.eventId !== 8 && { ProcessGuid: r.processGuid, ParentProcessGuid: r.parentGuid }),
      },
    }));
  };
  const browser = Boolean(session?.entry.url);
  const events = await read({ eventId: { in: browser ? [1, 3, 8, 22] : [1, 8] } });
  let tree = buildSampleTree(events, sampleName, browser);
  // Os arquivos so dos processos da amostra (o Windows grava milhares): a cada processo novo na
  // arvore, os dele, ate nao entrar mais nenhum.
  const loaded = new Set<string>();
  for (;;) {
    const fresh = tree.guids().filter((g) => !loaded.has(g));
    if (!fresh.length) return tree;
    for (const g of fresh) loaded.add(g);
    const files = await read({ eventId: 11, processGuid: { in: fresh } });
    if (!files.length) return tree;
    events.push(...files);
    tree = buildSampleTree(events, sampleName, browser);
  }
}

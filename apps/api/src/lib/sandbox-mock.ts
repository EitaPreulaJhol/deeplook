import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import { env } from '../env';
import type { ControlMethod } from './sandbox-control';

/**
 * Modo simulado do runner (SANDBOX_MOCK=true).
 * Mantem um "cluster" em memoria para permitir desenvolver e testar todo o
 * fluxo do sandbox sem ter um runner de verdade.
 */

interface MockVm {
  vmid: number;
  name: string;
  status: 'stopped' | 'running';
  tags?: string;
  config: Record<string, unknown>;
}

interface MockTask {
  upid: string;
  finishAt: number;
  exitstatus: string;
}

const vms = new Map<number, MockVm>();
const tasks = new Map<string, MockTask>();
const isos = new Map<string, number>();

let nextId = 9000;
let taskSeq = 0;

const CLONE_MS = 2000;
const START_MS = 1200;
const UPLOAD_MS = 1500;
const STOP_MS = 600;

/** Quantas listagens de processos o agente simulado ja fez. */
let agentRuns = 0;
/** O que cada execucao do agente pediu (pid -> tipo), para o exec-status responder certo. */
const agentJobs = new Map<
  number,
  | 'processes'
  | 'sysmon'
  | 'probe'
  | 'autorun'
  | 'memdump'
  | 'memread'
  | 'memclean'
  | 'clean'
  | 'dropstat'
  | 'roots'
  | 'generic'
  | 'linux'
>();
/** O script de cada execucao do agente (o dump de memoria le o deslocamento dele). */
const agentScripts = new Map<number, string>();

/**
 * Dump de memoria simulado (plans/novas-analises, item 3): o minidump que a "VM" grava (com gzip
 * aqui) e os PIDs que ela consegue despejar. Sem `dump`, o dump falha como o MiniDumpWriteDump.
 */
export const mockMemory = {
  dump: null as Buffer | null,
  gz: null as Buffer | null,
  cleaned: [] as string[],
  dumped: [] as number[],
};
/**
 * Respostas do agente por marcador do script (WIN_UPDATE_...), para os comandos sem simulacao
 * propria; `ran` guarda os que rodaram, em ordem.
 */
export const mockGuest = {
  replies: new Map<string, string | (() => string)>(),
  ran: [] as { marker: string; script: string }[],
  /** Uma VM Linux: responde aos comandos de shell e de Python (lib/sandbox-linux.ts). */
  linux: null as ((script: string) => string) | null,
};
const MARKERS = [
  'WIN_UPDATE_SCRIPTS_ON',
  'WIN_UPDATE_SCRIPTS_READ',
  'WIN_UPDATE_USER_ON',
  'WIN_UPDATE_USER_CLICKS',
  'WIN_UPDATE_REBOOT',
  'WIN_UPDATE_BOOT',
  'WIN_UPDATE_APIMON',
  'WIN_UPDATE_EXITDUMP',
];
/** Uma VM que da certo, para o ambiente simulado de desenvolvimento. */
const DEFAULT_REPLIES: Record<string, string> = {
  WIN_UPDATE_SCRIPTS_ON: 'SCRIPTS_ON\r\n',
  WIN_UPDATE_SCRIPTS_READ: 'SCRIPTS|0|\r\n',
  WIN_UPDATE_USER_ON: 'USER_OK\r\n',
  WIN_UPDATE_EXITDUMP: 'EXIT_NONE\r\n',
};
const markerOf = (script: string) => MARKERS.find((m) => script.startsWith(`# ${m}\n`));

/** A rede do runner: os modos oferecidos e os registros do gateway, por nome (ou SHA-256). */
export const mockNetwork = {
  modes: ['isolated', 'fake'] as ('isolated' | 'fake' | 'internet')[],
  files: new Map<string, Buffer>(),
  /** Templates alem do ativo (o de Linux, nos testes). */
  profiles: [] as { id: string; active: boolean; os: 'windows' | 'linux' | 'android' }[],
  /** Pedidos de mouse simulado. */
  sent: [] as { path: string; data: Buffer }[],
  /** A gravacao da tela: a hora de cada quadro. */
  frames: [] as number[],
  mouse: [] as { vmid: number; seconds: number }[],
  /** CAs instaladas na VM. */
  roots: [] as string[],
};
/** Arquivos que a "VM" tem para a recuperacao, pelo caminho (lib/sandbox-dropped.ts). */
export const mockFiles = new Map<string, Buffer>();
/** Execucoes automaticas da amostra que o agente simulado recebeu (os testes conferem). */
export const mockAutoRuns: { vmid: number; script: string }[] = [];
/**
 * Sysmon simulado: `broken` devolve saida ilegivel (agente que falha no meio); `extra` sao eventos
 * que a VM registrou depois (a leitura incremental os acrescenta); `clockAheadMs`, o quanto o
 * relogio da VM esta adiantado em relacao ao da API.
 */
export const mockSysmon = {
  broken: false,
  extra: [] as { id: number; rec: number; time: string; data: Record<string, string> }[],
  clockAheadMs: 0,
};
/** As proximas `calls` chamadas ao agente dao "got timeout", como o runner com a VM ocupada. */
export const mockAgentBusy = {
  calls: 0,
  /** O pedido de execucao da amostra da "got timeout" (e conta quantas vezes veio). */
  autorunStart: false,
  autorunTries: 0,
};
let agentPid = 1000;

/**
 * Eventos de exemplo do Sysmon (plano pos-revisao, item 5.3): a amostra abre um PowerShell, que
 * consulta um dominio, conecta nele, grava um arquivo e cria uma chave de inicializacao.
 */
export const MOCK_SYSMON_EVENTS = [
  {
    id: 1,
    rec: 101,
    time: '2026-11-13T12:00:01.0000000Z',
    data: {
      ProcessId: '4410',
      ParentProcessId: '3020',
      ProcessGuid: '{a0000000-0000-0000-0000-000000004410}',
      ParentProcessGuid: '{e0000000-0000-0000-0000-000000003020}',
      Image: 'D:\\fatura.exe',
      CommandLine: '"D:\\fatura.exe" /silent',
      ParentImage: 'C:\\Windows\\explorer.exe',
      User: 'SANDBOX\\analista',
      Hashes: 'SHA256=AB12',
    },
  },
  {
    id: 1,
    rec: 102,
    time: '2026-11-13T12:00:02.0000000Z',
    data: {
      ProcessId: '4512',
      ParentProcessId: '4410',
      ProcessGuid: '{b0000000-0000-0000-0000-000000004512}',
      ParentProcessGuid: '{a0000000-0000-0000-0000-000000004410}',
      Image: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      CommandLine: 'powershell -enc SQBFAFgA',
      ParentImage: 'D:\\fatura.exe',
    },
  },
  {
    id: 22,
    rec: 103,
    time: '2026-11-13T12:00:03.0000000Z',
    data: {
      Image: 'powershell.exe',
      ProcessGuid: '{b0000000-0000-0000-0000-000000004512}',
      QueryName: 'c2.evil.example',
      QueryResults: '203.0.113.7;',
    },
  },
  {
    id: 3,
    rec: 104,
    time: '2026-11-13T12:00:04.0000000Z',
    data: {
      Image: 'powershell.exe',
      ProcessGuid: '{b0000000-0000-0000-0000-000000004512}',
      Protocol: 'tcp',
      DestinationIp: '203.0.113.7',
      DestinationPort: '443',
      DestinationHostname: '-',
    },
  },
  {
    id: 11,
    rec: 105,
    time: '2026-11-13T12:00:05.0000000Z',
    data: {
      Image: 'powershell.exe',
      ProcessGuid: '{b0000000-0000-0000-0000-000000004512}',
      TargetFilename: 'C:\\Users\\Public\\stage2.dll',
    },
  },
  {
    id: 13,
    rec: 106,
    time: '2026-11-13T12:00:06.0000000Z',
    data: {
      Image: 'powershell.exe',
      ProcessGuid: '{b0000000-0000-0000-0000-000000004512}',
      EventType: 'SetValue',
      TargetObject: 'HKU\\S-1-5-21\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\\upd',
      Details: 'C:\\Users\\Public\\stage2.dll',
    },
  },
];

/** MAC da placa de rede de uma VM simulada (OUI Dell, a mesma do runner). */
export function mockMac(vmid: number): string {
  const hex = vmid.toString(16).toUpperCase().padStart(6, '0');
  return `B8:2A:72:${hex.slice(0, 2)}:${hex.slice(2, 4)}:${hex.slice(4, 6)}`;
}

export function mockReset(): void {
  mockSysmon.broken = false;
  mockSysmon.extra = [];
  mockSysmon.clockAheadMs = 0;
  mockFiles.clear();
  mockNetwork.modes = ['isolated', 'fake'];
  mockNetwork.files.clear();
  mockNetwork.roots.length = 0;
  mockNetwork.mouse.length = 0;
  mockNetwork.sent.length = 0;
  mockNetwork.frames.length = 0;
  mockNetwork.profiles.length = 0;
  mockGuest.replies.clear();
  mockGuest.ran.length = 0;
  mockGuest.linux = null;
  mockMemory.dump = null;
  mockMemory.gz = null;
  mockMemory.cleaned = [];
  mockMemory.dumped = [];
  agentRuns = 0;
  agentJobs.clear();
  mockAutoRuns.length = 0;
  agentPid = 1000;
  vms.clear();
  tasks.clear();
  isos.clear();
  nextId = 9000;
  taskSeq = 0;
}

function upid(kind: string, vmid: number): string {
  taskSeq += 1;
  return `UPID:mock:0000${taskSeq.toString(16).padStart(4, '0')}:00000000:00000000:${kind}:${vmid}:root@pam:`;
}

function schedule(kind: string, vmid: number, ms: number, exitstatus = 'OK'): string {
  const id = upid(kind, vmid);
  tasks.set(id, { upid: id, finishAt: Date.now() + ms, exitstatus });
  return id;
}

export function mockUploadIso(filename: string, size: number): Promise<string> {
  isos.set(filename, size);
  return Promise.resolve(schedule('imgcopy', 0, UPLOAD_MS));
}

/** PNG 1x1 valido (usado no lugar do screenshot real no modo mock). */
export function mockScreenshot(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    'base64',
  );
}

export async function controlMock(
  path: string,
  method: ControlMethod,
  body?: Record<string, unknown>,
): Promise<unknown> {
  const clean = path.split('?')[0];

  if (clean.endsWith('/recording')) {
    return { now: Date.now(), frames: mockNetwork.frames.map((at) => ({ at })) };
  }
  if (clean === '/version') return { version: '8.2.2', release: 'mock' };

  if (clean === '/cluster/nextid') return String(nextId);

  if (clean === '/access/ticket') {
    return { ticket: 'SANDBOX:mock:0::mock', CSRFPreventionToken: 'mock-csrf' };
  }

  // ---- storage ----
  if (/\/storage\/[^/]+\/status$/.test(clean)) {
    return { content: 'iso,vztmpl,backup', active: 1 };
  }
  if (/\/storage\/[^/]+\/content$/.test(clean)) {
    return [...isos.keys()].map((name) => ({ volid: `iso/${name}`, content: 'iso' }));
  }
  if (/\/storage\/[^/]+\/content\/[^/]+$/.test(clean) && method === 'DELETE') {
    const volid = decodeURIComponent(clean.split('/').pop() ?? '');
    isos.delete(volid.replace(/^.*\//, ''));
    return null;
  }

  // ---- tasks ----
  const taskMatch = clean.match(/\/tasks\/(.+)\/status$/);
  if (taskMatch) {
    const id = decodeURIComponent(taskMatch[1]);
    const task = tasks.get(id);
    if (!task) return { status: 'stopped', exitstatus: 'OK' };
    if (Date.now() < task.finishAt) return { status: 'running' };
    tasks.delete(id);
    return { status: 'stopped', exitstatus: task.exitstatus };
  }

  // ---- lista de VMs do node (reconciliacao) ----
  if (clean.endsWith('/qemu') && method === 'GET') {
    return [...vms.values()].map((vm) => ({
      vmid: vm.vmid,
      name: vm.name,
      status: vm.status,
      tags: vm.tags,
      template: vm.config.template ? 1 : undefined,
    }));
  }

  const vmMatch = clean.match(/\/qemu\/(\d+)(\/.*)?$/);
  if (vmMatch) {
    const vmid = Number(vmMatch[1]);
    const rest = vmMatch[2] ?? '';

    if (rest === '/clone' && method === 'POST') {
      const newId = Number(body?.newid ?? 0) || nextId;
      vms.set(newId, {
        vmid: newId,
        name: String(body?.name ?? `vm-${newId}`),
        status: 'stopped',
        // Placa de rede com MAC (plano pos-revisao, 5.4: a captura filtra por ele).
        config: { net0: `virtio=${mockMac(newId)},bridge=vmbr1,firewall=0` },
      });
      nextId = Math.max(nextId, newId) + 1;
      return schedule('qmclone', newId, CLONE_MS);
    }

    if (rest === '/config' && method === 'PUT') {
      const vm = vms.get(vmid);
      if (!vm) throw new Error(`VM ${vmid} nao existe`);
      vm.config = { ...vm.config, ...(body ?? {}) };
      if (body?.name) vm.name = String(body.name);
      if (body?.tags) vm.tags = String(body.tags);
      return null;
    }

    if (rest === '/config' && method === 'GET') {
      return vms.get(vmid)?.config ?? {};
    }

    if (rest === '/status/current') {
      // O template e criado sob demanda para o health check passar no modo mock.
      if (!vms.has(vmid) && vmid === env.SANDBOX_TEMPLATE_VMID) {
        vms.set(vmid, {
          vmid,
          name: `${env.SANDBOX_TAG}-template`,
          status: 'stopped',
          // Como no runner: o template tem a flag e, de proposito, a etiqueta do sandbox (o clone a
          // herda); a protecao do template nao pode depender de nenhuma das duas faltar.
          tags: env.SANDBOX_TAG,
          config: { template: 1, tags: env.SANDBOX_TAG },
        });
      }
      const vm = vms.get(vmid);
      if (!vm) throw new Error(`VM ${vmid} nao existe`);
      return { vmid, name: vm.name, status: vm.status, qmpstatus: vm.status };
    }

    if (rest === '/status/start' && method === 'POST') {
      const vm = vms.get(vmid);
      if (!vm) throw new Error(`VM ${vmid} nao existe`);
      vm.status = 'running';
      return schedule('qmstart', vmid, START_MS);
    }

    if ((rest === '/status/stop' || rest === '/status/shutdown') && method === 'POST') {
      const vm = vms.get(vmid);
      if (vm) vm.status = 'stopped';
      return schedule('qmstop', vmid, STOP_MS);
    }

    if (rest === '/vncproxy' && method === 'POST') {
      return { port: 5900 + (vmid % 100), ticket: `SANDBOXVNC:mock:${vmid}`, user: 'mock' };
    }

    if (rest === '/screenshot') return {};

    if (rest === '' && method === 'DELETE') {
      vms.delete(vmid);
      return schedule('qmdestroy', vmid, STOP_MS);
    }

    if (rest === '/agent/ping') {
      throw new Error('agent nao disponivel no mock');
    }

    // Agente do guest (revisao 3.7): um Windows com tres processos e, a partir da segunda
    // listagem, mais dois, como se a amostra tivesse comecado a rodar.
    // VM 9999: simula o agente desligado no guest.
    if (rest.startsWith('/agent/') && vmid === 9999) {
      throw new Error('QEMU guest agent is not running');
    }
    if (rest.startsWith('/agent/') && mockAgentBusy.calls > 0) {
      mockAgentBusy.calls -= 1;
      throw new Error(`VM ${vmid} qga command 'guest-exec' failed - got timeout`);
    }
    if (rest === '/agent/get-osinfo') {
      return mockGuest.linux
        ? { result: { id: 'ubuntu', name: 'Ubuntu' } }
        : { result: { id: 'mswindows', name: 'Microsoft Windows 10' } };
    }
    if (rest === '/agent/exec' && method === 'POST') {
      const command = (body?.command ?? []) as string[];
      // PowerShell em Base64: o marcador diz qual comando e (execucao automatica, conferencia do
      // Sysmon ou a leitura dele).
      const encoded = command.includes('-EncodedCommand') ? command.at(-1) : null;
      const script = encoded ? Buffer.from(encoded, 'base64').toString('utf16le') : '';
      const raw = command.at(-1) ?? '';
      const unix =
        mockGuest.linux && /^\/(?:usr\/|system\/)?bin\/|^\/data\//.test(command[0] ?? '');
      const kind = unix
        ? 'linux'
        : !encoded
          ? raw.includes('WIN_UPDATE_CLEAN')
            ? 'clean'
            : 'processes'
          : markerOf(script)
            ? 'generic'
            : script.includes('WIN_UPDATE_ROOTS')
              ? 'roots'
              : script.includes('WIN_UPDATE_DROPSTAT')
                ? 'dropstat'
                : script.includes('WIN_UPDATE_MEMDUMP')
                  ? 'memdump'
                  : script.includes('WIN_UPDATE_MEMREAD')
                    ? 'memread'
                    : script.includes('WIN_UPDATE_MEMCLEAN')
                      ? 'memclean'
                      : script.includes('WIN_UPDATE_AUTORUN')
                        ? 'autorun'
                        : script.includes('WIN_UPDATE_SYSMON_PROBE')
                          ? 'probe'
                          : 'sysmon';
      if (kind === 'autorun' && mockAgentBusy.autorunStart) {
        mockAgentBusy.autorunTries += 1;
        throw new Error(`VM ${vmid} qga command 'guest-exec' failed - got timeout`);
      }
      if (kind === 'autorun') mockAutoRuns.push({ vmid, script });
      if (kind === 'processes') agentRuns += 1;
      agentPid += 1;
      agentJobs.set(agentPid, kind);
      agentScripts.set(agentPid, unix ? command.join('\n') : script);
      return { pid: agentPid };
    }
    // VM 9998: Windows sem o Sysmon no template (plano pos-revisao, item 5.3).
    const execPid = Number(/pid=(\d+)/.exec(path)?.[1] ?? 0);
    if (rest.startsWith('/agent/exec-status') && agentJobs.get(execPid) === 'memdump') {
      const pid = Number(/\$target = (\d+)/.exec(agentScripts.get(execPid) ?? '')?.[1]);
      if (!mockMemory.dump) {
        return { exited: 1, exitcode: 0, 'out-data': 'DUMP_FALHOU|5\r\n' };
      }
      mockMemory.gz ??= gzipSync(mockMemory.dump);
      mockMemory.dumped.push(pid);
      const sha = createHash('sha256').update(mockMemory.gz).digest('hex');
      const path = `C:\\Windows\\Temp\\deeplook-mem\\${pid}.dmp.gz`;
      return {
        exited: 1,
        exitcode: 0,
        'out-data': `DUMP_OK|${mockMemory.dump.length}|${mockMemory.gz.length}|${sha}|${path}\r\n`,
      };
    }
    if (rest.startsWith('/agent/exec-status') && agentJobs.get(execPid) === 'linux') {
      return {
        exited: 1,
        exitcode: 0,
        'out-data': mockGuest.linux?.(agentScripts.get(execPid) ?? '') ?? '',
      };
    }
    if (rest.startsWith('/agent/exec-status') && agentJobs.get(execPid) === 'generic') {
      const script = agentScripts.get(execPid) ?? '';
      const marker = markerOf(script) ?? '';
      mockGuest.ran.push({ marker, script });
      const reply = mockGuest.replies.get(marker) ?? DEFAULT_REPLIES[marker] ?? '';
      return {
        exited: 1,
        exitcode: 0,
        'out-data': typeof reply === 'function' ? reply() : reply,
      };
    }
    if (rest.startsWith('/agent/exec-status') && agentJobs.get(execPid) === 'roots') {
      const der = /FromBase64String\('([^']+)'\)/.exec(agentScripts.get(execPid) ?? '')?.[1] ?? '';
      mockNetwork.roots.push(der);
      return { exited: 1, exitcode: 0, 'out-data': 'CA_OK\r\n' };
    }
    if (rest.startsWith('/agent/exec-status') && agentJobs.get(execPid) === 'dropstat') {
      const path = /-LiteralPath '([^']+)'/.exec(agentScripts.get(execPid) ?? '')?.[1] ?? '';
      const data = mockFiles.get(path);
      const sha = data && createHash('sha256').update(data).digest('hex');
      return {
        exited: 1,
        exitcode: 0,
        'out-data': data ? `DROP_OK|${data.length}|${sha}\r\n` : 'DROP_SUMIU\r\n',
      };
    }
    if (rest.startsWith('/agent/exec-status') && agentJobs.get(execPid) === 'memread') {
      const m = /off=(\d+) len=(\d+)/.exec(agentScripts.get(execPid) ?? '');
      const off = Number(m?.[1] ?? 0);
      const len = Number(m?.[2] ?? 0);
      const from = /OpenRead\('([^']+)'\)/.exec(agentScripts.get(execPid) ?? '')?.[1] ?? '';
      const part = (mockFiles.get(from) ?? mockMemory.gz ?? Buffer.alloc(0)).subarray(
        off,
        off + len,
      );
      return { exited: 1, exitcode: 0, 'out-data': `${part.toString('base64')}\r\n` };
    }
    if (rest.startsWith('/agent/exec-status') && agentJobs.get(execPid) === 'clean') {
      return { exited: 1, exitcode: 0, 'out-data': 'CLEAN' };
    }
    if (rest.startsWith('/agent/exec-status') && agentJobs.get(execPid) === 'memclean') {
      mockMemory.cleaned.push(agentScripts.get(execPid) ?? '');
      return { exited: 1, exitcode: 0, 'out-data': '' };
    }
    if (rest.startsWith('/agent/exec-status') && agentJobs.get(execPid) === 'probe') {
      return { exited: 1, exitcode: 0, 'out-data': vmid === 9998 ? 'SYSMON_AUSENTE' : 'SYSMON_OK' };
    }
    if (rest.startsWith('/agent/exec-status') && agentJobs.get(execPid) === 'autorun') {
      return { exited: 1, exitcode: 0, 'out-data': 'AUTORUN_OK|SANDBOX\\analista\r\n' };
    }
    if (rest.startsWith('/agent/exec-status') && agentJobs.get(execPid) === 'sysmon') {
      const out =
        vmid === 9998
          ? 'SYSMON_SEM_DADOS'
          : mockSysmon.broken
            ? 'saida cortada'
            : JSON.stringify({
                now: new Date(Date.now() + mockSysmon.clockAheadMs).toISOString(),
                events: [...MOCK_SYSMON_EVENTS, ...mockSysmon.extra],
              });
      return { exited: 1, exitcode: 0, 'out-data': out };
    }
    if (rest.startsWith('/agent/exec-status')) {
      const lines = [
        '"ProcessId","ParentProcessId","Name","CommandLine"',
        '"4","0","System",""',
        '"612","4","smss.exe","\\SystemRoot\\System32\\smss.exe"',
        '"3020","2988","explorer.exe","C:\\Windows\\Explorer.EXE"',
        ...(agentRuns > 1
          ? [
              '"4410","3020","fatura.exe","""D:\\fatura.exe"" /silent"',
              '"4512","4410","powershell.exe","powershell -enc SQBFAFgA"',
            ]
          : []),
      ];
      return { exited: 1, exitcode: 0, 'out-data': lines.join('\r\n') };
    }
  }

  throw new Error(`mock: rota nao implementada ${method} ${path}`);
}

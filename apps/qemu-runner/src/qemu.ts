import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { copyFile, open, readFile, readdir, rm, stat, statfs } from 'node:fs/promises';
import { closeSync, existsSync, openSync } from 'node:fs';
import os from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

import { config } from './config';
import { log, reason } from './log';
import { moveMouse } from './mouse';
import { ppmToPng } from './png';
import { qgaClose, qgaExecStatus, qgaRequest, qgaStarted } from './qga';
import { QmpClient } from './qmp';
import { type Frame, Recorder } from './recorder';
import { Tasks } from './tasks';
import {
  ensureDir,
  randomHex,
  randomMac,
  randomUuid,
  readJson,
  removeFile,
  safeName,
  sleep,
  vncPassword,
  writeJsonAtomic,
} from './util';

const execFileAsync = promisify(execFile);
const PAGE_SIZE = 4096;
const CLOCK_TICKS = 100;
/** Bytes por pedido ao agente ao gravar um arquivo na VM. */
const FILE_CHUNK = 128 * 1024;

export class VmError extends Error {
  constructor(
    message: string,
    readonly status = 500,
  ) {
    super(message);
    this.name = 'VmError';
  }
}

export interface VmConfig {
  name?: string;
  description?: string;
  tags?: string;
  ide2?: string;
  net0?: string;
  [key: string]: unknown;
}

export interface Vm {
  vmid: number;
  name: string;
  status: 'stopped' | 'running';
  template?: boolean;
  dir: string;
  disk: string;
  iso: string | null;
  isoVolume: string | null;
  varsFile: string | null;
  mac: string;
  uuid: string;
  diskSerial: string;
  storage?: 'ide' | 'nvme';
  nvmeIntel?: boolean;
  nvmeModel?: string;
  machine?: string;
  cpuModel?: string;
  cpuFlags?: string;
  cpuCores?: number;
  cpuThreads?: number;
  diskModel?: string;
  macPrefix?: string;
  smbios?: string;
  cpus: number;
  memoryMb: number;
  vncPassword: string;
  vncTicket: string | null;
  vncPort: number;
  pid: number | null;
  startedAt: string | null;
  createdAt: string;
  tags: string;
  description: string;
  config: VmConfig;
  /** O sistema do template (profile.json); os antigos nao dizem e sao Windows. */
  os?: GuestOs;
  network?: NetworkMode;
  /** Abrir o TLS no modo internet (na simulada ele e sempre aberto). */
  tlsInspect?: boolean;
}

interface State {
  nextId: number;
  vms: Vm[];
}

/**
 * A rede da VM. isolated: a do proprio QEMU, sem saida e sem resposta. fake: internet simulada pelo
 * gateway. internet: saida real, pelo gateway e pelo proxy.
 */
export const NETWORK_MODES = ['isolated', 'fake', 'internet'] as const;
export type GuestOs = 'windows' | 'linux' | 'android';
const guestOs = (value: unknown): GuestOs =>
  value === 'linux' || value === 'android' ? value : 'windows';
export type NetworkMode = (typeof NETWORK_MODES)[number];

/** Arquivos que o gateway deixa na pasta da VM e a API busca. */
export const NETWORK_FILES = { events: 'events.jsonl', ca: 'ca.pem', keys: 'keys.log' } as const;

const TICKET_PREFIX = 'SANDBOXVNC:qemu:';

function isAlive(pid: number | null): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(
  child: ChildProcess | null,
  pid: number | null,
  timeoutMs: number,
): Promise<boolean> {
  if (child) {
    if (child.exitCode !== null) return true;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.off('exit', onExit);
        resolve(false);
      }, timeoutMs);
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      child.once('exit', onExit);
    });
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await sleep(250);
  }
  return !isAlive(pid);
}

async function qemuFormat(path: string): Promise<string> {
  const { stdout } = await execFileAsync(config.qemuImg, ['info', '--output=json', path], {
    timeout: 30_000,
  });
  const info = JSON.parse(stdout) as { format?: string };
  return info.format || 'qcow2';
}

export class QemuRunner {
  readonly tasks = new Tasks();
  readonly ready: Promise<void>;
  private readonly vms = new Map<number, Vm>();
  private readonly children = new Map<number, ChildProcess>();
  private readonly qmps = new Map<number, QmpClient>();
  private readonly tpmProcesses = new Map<number, ChildProcess>();
  private readonly gateways = new Map<number, ChildProcess>();
  private readonly recorders = new Map<number, Recorder>();
  private nextId = 1001;
  private saving: Promise<void> | null = null;

  constructor() {
    this.ready = this.init();
  }

  private async init(): Promise<void> {
    await ensureDir(config.dataDir);
    await ensureDir(config.isoDir);
    await ensureDir(config.vmDir);
    await ensureDir(config.logDir);
    const state = await readJson<State>(config.stateFile, { nextId: 1001, vms: [] });
    this.nextId = Number(state.nextId) || 1001;
    for (const vm of state.vms ?? []) {
      if (!vm || vm.vmid === config.templateVmid) continue;
      vm.dir = join(config.vmDir, String(vm.vmid));
      vm.disk = join(vm.dir, 'disk.qcow2');
      vm.varsFile = vm.varsFile ? join(vm.dir, 'OVMF_VARS.fd') : null;
      vm.machine ??= config.machine;
      vm.cpuModel ??= config.cpuModel;
      vm.cpuFlags ??= config.cpuFlags;
      vm.cpuCores ??= config.cpuCores || vm.cpus;
      vm.cpuThreads ??= config.cpuThreads || 1;
      vm.diskModel ??= config.diskModel;
      vm.macPrefix ??= config.macPrefix;
      vm.smbios ??= config.smbios;
      vm.status = isAlive(vm.pid) ? 'running' : 'stopped';
      if (vm.status === 'stopped') {
        vm.pid = null;
        vm.startedAt = null;
      }
      this.vms.set(vm.vmid, vm);
      this.nextId = Math.max(this.nextId, vm.vmid + 1);
    }
    log.info(`estado carregado: ${this.vms.size} VM(s), proximo id ${this.nextId}`);
    await this.save();
  }

  private async save(): Promise<void> {
    // Serializa as gravacoes: duas mudancas ao mesmo tempo nao podem perder a ultima.
    const run = async () => {
      const state: State = {
        nextId: this.nextId,
        vms: [...this.vms.values()].map((vm) => ({ ...vm })),
      };
      await writeJsonAtomic(config.stateFile, state);
    };
    const next = (this.saving ?? Promise.resolve()).then(run, run);
    this.saving = next.catch(() => undefined);
    await next;
  }

  nextVmId(): string {
    while (this.vms.has(this.nextId) || this.nextId === config.templateVmid) this.nextId += 1;
    return String(this.nextId);
  }

  templateExists(): boolean {
    return Boolean(config.templatePath) && !this.templateMissing;
  }

  private templateMissing = false;

  /** Caminho do template de um perfil; sem perfil, usa o template ativo. */
  private templateFor(profile = ''): { path: string; vars: string } {
    if (!profile) return { path: config.templatePath, vars: config.templateVars };
    if (!/^[a-z0-9][a-z0-9.-]*$/.test(profile)) {
      throw new VmError(`perfil invalido: ${profile}`, 400);
    }
    const dir = join(config.templatesDir, profile);
    // disk.qcow2 nos templates novos (o de Linux); windows.qcow2 nos de sempre.
    const disk = join(dir, 'disk.qcow2');
    return {
      path: existsSync(disk) ? disk : join(dir, 'windows.qcow2'),
      vars: join(dir, 'OVMF_VARS.fd'),
    };
  }

  async checkTemplate(profile = ''): Promise<boolean> {
    try {
      const info = await stat(this.templateFor(profile).path);
      if (!profile) this.templateMissing = false;
      return info.isFile() && info.size > 0;
    } catch {
      if (!profile) this.templateMissing = true;
      return false;
    }
  }

  /** Perfis instalados no volume do runner. */
  async profiles(): Promise<{ id: string; active: boolean; os: GuestOs }[]> {
    const entries = await readdir(config.templatesDir, { withFileTypes: true }).catch(() => []);
    const out: { id: string; active: boolean; os: GuestOs }[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      if (!/^[a-z0-9][a-z0-9.-]*$/.test(id)) continue;
      const isFile = (name: string) =>
        stat(join(config.templatesDir, id, name))
          .then((s) => s.isFile() && s.size > 0)
          .catch(() => false);
      const [disk, windows, vars] = await Promise.all(
        ['disk.qcow2', 'windows.qcow2', 'OVMF_VARS.fd'].map(isFile),
      );
      if (!disk && !(windows && vars)) continue;
      const meta = await readJson<{ os?: string }>(
        join(config.templatesDir, id, 'profile.json'),
        {},
      );
      out.push({
        id,
        active: id === config.profile,
        os: guestOs(meta.os),
      });
    }
    return out.sort((a, b) => Number(b.active) - Number(a.active) || a.id.localeCompare(b.id));
  }

  list(): Vm[] {
    return [...this.vms.values()].sort((a, b) => a.vmid - b.vmid);
  }

  get(vmid: number): Vm {
    const vm = this.vms.get(vmid);
    if (!vm) throw new VmError(`VM ${vmid} nao existe`, 404);
    return vm;
  }

  private async qmp(vm: Vm): Promise<QmpClient> {
    const existing = this.qmps.get(vm.vmid);
    if (existing) return existing;
    const client = await QmpClient.connect(join(vm.dir, 'qmp.sock'), 10_000);
    this.qmps.set(vm.vmid, client);
    client.on('close', () => {
      if (this.qmps.get(vm.vmid) === client) this.qmps.delete(vm.vmid);
    });
    return client;
  }

  private qemuArgs(vm: Vm): string[] {
    const machine = vm.machine ?? config.machine;
    const cpuModel = vm.cpuModel ?? config.cpuModel;
    const cpuFlags = vm.cpuFlags ?? config.cpuFlags;
    const smbios = vm.smbios ?? config.smbios;
    const cpus = vm.cpus || config.cpus;
    let cores = vm.cpuCores || config.cpuCores || cpus;
    let threads = vm.cpuThreads || config.cpuThreads || 1;
    if (cores * threads !== cpus) {
      cores = cpus;
      threads = 1;
    }
    const args: string[] = [
      '-nodefaults',
      '-name',
      `${vm.name},process=qemu-${vm.vmid}`,
      '-machine',
      `${machine},accel=kvm,smm=on,vmport=off`,
      '-cpu',
      cpuFlags ? `${cpuModel},${cpuFlags}` : cpuModel,
      '-smp',
      `${cpus},sockets=1,cores=${cores},threads=${threads}`,
      '-m',
      String(vm.memoryMb),
      '-uuid',
      vm.uuid,
      '-rtc',
      `base=${(vm.os ?? 'windows') === 'windows' ? 'localtime' : 'utc'},clock=host,driftfix=slew`,
      '-boot',
      `order=${config.bootOrder},menu=off`,
      '-vga',
      'std',
      '-device',
      'nec-usb-xhci,id=xhci',
      '-device',
      'usb-tablet,bus=xhci.0',
      '-device',
      'usb-kbd,bus=xhci.0',
      '-netdev',
      (vm.network ?? 'isolated') === 'isolated'
        ? `user,id=net0${config.allowEgress ? '' : ',restrict=on'}`
        : `stream,id=net0,server=off,addr.type=unix,addr.path=${join(vm.dir, 'net.sock')}`,
      '-device',
      `e1000e,netdev=net0,mac=${vm.mac}`,
      '-qmp',
      `unix:${join(vm.dir, 'qmp.sock')},server=on,wait=off`,
      '-chardev',
      `socket,path=${join(vm.dir, 'qga.sock')},server=on,wait=off,id=qga0`,
      '-device',
      'virtio-serial',
      '-device',
      'virtserialport,chardev=qga0,name=org.qemu.guest_agent.0',
      '-vnc',
      `unix:${join(vm.dir, 'vnc.sock')},password=on`,
      '-monitor',
      'none',
      '-serial',
      'none',
      '-parallel',
      'none',
      '-no-user-config',
      '-pidfile',
      join(vm.dir, 'qemu.pid'),
      '-drive',
      `file=${vm.disk},if=none,id=disk0,format=qcow2,cache=writeback,discard=unmap`,
      ...(vm.storage === 'nvme'
        ? [
            '-device',
            `nvme,drive=disk0,serial=${vm.diskSerial}${vm.nvmeIntel === false ? '' : ',use-intel-id=on'},model=${vm.nvmeModel ?? 'INTEL SSDPEKKW512G7'}`,
          ]
        : [
            '-device',
            `ide-hd,drive=disk0,bus=ide.0,model=${vm.diskModel ?? config.diskModel},serial=${vm.diskSerial}`,
          ]),
    ];

    if (config.uefi) {
      const vars = vm.varsFile ?? join(vm.dir, 'OVMF_VARS.fd');
      args.push(
        '-drive',
        `if=pflash,format=raw,readonly=on,file=${config.ovmfCode}`,
        '-drive',
        `if=pflash,format=raw,file=${vars}`,
      );
    }
    if (vm.iso) {
      args.push(
        '-drive',
        `file=${vm.iso},if=none,id=cd0,media=cdrom,readonly=on`,
        '-device',
        'ide-cd,drive=cd0,bus=ide.1',
      );
    }
    if (config.capture) {
      args.push('-object', `filter-dump,id=dump0,netdev=net0,file=${join(vm.dir, 'traffic.pcap')}`);
    }
    if (config.tpm) {
      args.push(
        '-chardev',
        `socket,id=chrtpm,path=${join(vm.dir, 'swtpm.sock')}`,
        '-tpmdev',
        'emulator,id=tpm0,chardev=chrtpm',
        '-device',
        'tpm-crb,tpmdev=tpm0',
      );
    }
    if (config.qemuSandbox) {
      args.push(
        '-sandbox',
        'on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny',
      );
    }
    for (const entry of smbios
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)) {
      args.push('-smbios', entry);
    }
    return args;
  }

  async clone(vmid: number, name: string, full = false, profile = ''): Promise<string> {
    const template = this.templateFor(profile);
    if (!(await this.checkTemplate(profile))) {
      throw new VmError(`template nao encontrado em ${template.path}`, 500);
    }
    if (this.vms.has(vmid)) throw new VmError(`VM ${vmid} ja existe`, 409);
    const dir = join(config.vmDir, String(vmid));
    await ensureDir(dir);
    const disk = join(dir, 'disk.qcow2');
    try {
      if (full) {
        await execFileAsync(config.qemuImg, ['convert', '-O', 'qcow2', template.path, disk], {
          timeout: 30 * 60_000,
        });
      } else {
        const format = await qemuFormat(template.path);
        await execFileAsync(
          config.qemuImg,
          ['create', '-f', 'qcow2', '-b', template.path, '-F', format, disk],
          { timeout: 60_000 },
        );
      }
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw new VmError(`falha ao criar o disco da VM ${vmid}: ${reason(err)}`, 500);
    }

    let vars: string | null = null;
    if (config.uefi) {
      const sourceVars = template.vars;
      const fallbackVars = config.ovmfVars;
      vars = join(dir, 'OVMF_VARS.fd');
      try {
        const source = await stat(sourceVars)
          .then(() => sourceVars)
          .catch(() => fallbackVars);
        await copyFile(source, vars);
      } catch (err) {
        await rm(dir, { recursive: true, force: true });
        throw new VmError(`falha ao copiar o OVMF_VARS: ${reason(err)}`, 500);
      }
    }

    // Perfil pode declarar o tipo de disco (Q35 NVMe) em profile.json.
    let storage: 'ide' | 'nvme' = 'ide';
    let nvmeIntel = true;
    let nvmeModel = 'INTEL SSDPEKKW512G7';
    let machine = config.machine;
    let cpuModel = config.cpuModel;
    let cpuFlags = config.cpuFlags;
    let cpus = config.cpus;
    let cpuCores = config.cpuCores || config.cpus;
    let cpuThreads = config.cpuThreads || 1;
    let memoryMb = config.memoryMb;
    let diskModel = config.diskModel;
    let macPrefix = config.macPrefix;
    let smbios = config.smbios;
    let os: GuestOs = 'windows';
    if (profile) {
      try {
        const meta = JSON.parse(
          await readFile(join(config.templatesDir, profile, 'profile.json'), 'utf8'),
        ) as {
          storage?: string;
          nvmeIntel?: boolean;
          nvmeModel?: string;
          machine?: string;
          cpuModel?: string;
          cpuFlags?: string;
          cpus?: number;
          cpuCores?: number;
          cpuThreads?: number;
          memoryMb?: number;
          diskModel?: string;
          macPrefix?: string;
          smbios?: string;
          os?: string;
        };
        if (meta.storage === 'nvme') storage = 'nvme';
        if (meta.nvmeIntel === false) nvmeIntel = false;
        if (meta.nvmeModel) nvmeModel = meta.nvmeModel;
        if (meta.machine) machine = meta.machine;
        if (meta.cpuModel) cpuModel = meta.cpuModel;
        if (meta.cpuFlags !== undefined) cpuFlags = meta.cpuFlags;
        if (Number(meta.cpus) > 0) cpus = Number(meta.cpus);
        if (Number(meta.cpuCores) > 0) cpuCores = Number(meta.cpuCores);
        if (Number(meta.cpuThreads) > 0) cpuThreads = Number(meta.cpuThreads);
        if (Number(meta.memoryMb) > 0) memoryMb = Number(meta.memoryMb);
        if (meta.diskModel) diskModel = meta.diskModel;
        if (meta.macPrefix) macPrefix = meta.macPrefix;
        if (meta.smbios) smbios = meta.smbios;
        os = guestOs(meta.os);
      } catch {
        /* perfil antigo/sem metadata: usa configuracao global */
      }
    }
    if (cpuCores * cpuThreads !== cpus) {
      cpuCores = cpus;
      cpuThreads = 1;
    }

    const mac = randomMac(macPrefix);
    const vm: Vm = {
      vmid,
      name: name || `deeplook-${vmid}`,
      status: 'stopped',
      dir,
      disk,
      iso: null,
      isoVolume: null,
      varsFile: vars,
      mac,
      uuid: randomUuid(),
      diskSerial: `S${vmid}${Math.floor(Math.random() * 1e9)}`.slice(0, 20),
      storage,
      nvmeIntel,
      nvmeModel,
      machine,
      cpuModel,
      cpuFlags,
      cpuCores,
      cpuThreads,
      diskModel,
      macPrefix,
      smbios,
      os,
      cpus,
      memoryMb,
      vncPassword: vncPassword(),
      vncTicket: null,
      vncPort: 5900 + (vmid % 1000),
      pid: null,
      startedAt: null,
      createdAt: new Date().toISOString(),
      tags: '',
      description: '',
      config: {
        net0: `e1000e=${mac},bridge=vmbr0,firewall=0`,
        name: name || `deeplook-${vmid}`,
      },
    };
    this.vms.set(vmid, vm);
    this.nextId = Math.max(this.nextId, vmid + 1);
    await this.save();
    log.info(`clone criado: VM ${vmid} (${vm.name})`);
    return this.tasks.create();
  }

  async configGet(vmid: number): Promise<VmConfig> {
    if (vmid === config.templateVmid) {
      if (!(await this.checkTemplate())) throw new VmError(`template ${vmid} nao existe`, 404);
      return { name: `deeplook-template-${vmid}`, template: 1, tags: 'deeplook-sandbox' };
    }
    const vm = this.get(vmid);
    return {
      name: vm.name,
      description: vm.description,
      tags: vm.tags,
      ...(vm.isoVolume ? { ide2: vm.isoVolume } : {}),
      storage: vm.storage ?? 'ide',
      net0: `e1000e=${vm.mac},bridge=vmbr0,firewall=0`,
      ...vm.config,
    };
  }

  async configPut(
    vmid: number,
    body: Record<string, string | string[] | undefined>,
  ): Promise<void> {
    const vm = this.get(vmid);
    const single = (value: string | string[] | undefined): string | undefined =>
      Array.isArray(value) ? value.at(-1) : value;
    const name = single(body.name);
    if (name) vm.name = name;
    const description = single(body.description);
    if (description !== undefined) vm.description = description;
    const tags = single(body.tags);
    if (tags !== undefined) vm.tags = tags;
    const ide2 = single(body.ide2);
    if (ide2 !== undefined) {
      vm.config.ide2 = ide2;
      const volume = ide2.split(',')[0];
      vm.isoVolume = volume;
      const file = this.isoPathFromVolume(volume);
      vm.iso =
        file &&
        (await stat(file)
          .then(() => true)
          .catch(() => false))
          ? file
          : null;
    }
    const net0 = single(body.net0);
    if (net0) vm.config.net0 = net0;
    const network = single(body.network);
    if (network !== undefined) {
      if (!(await this.networkModes()).includes(network as NetworkMode)) {
        throw new VmError(`modo de rede indisponivel no runner: ${network}`, 400);
      }
      vm.network = network as NetworkMode;
    }
    const tls = single(body.tls_inspect);
    if (tls !== undefined) vm.tlsInspect = ['1', 'true'].includes(tls);
    for (const [key, value] of Object.entries(body)) {
      if (['name', 'description', 'tags', 'ide2', 'net0', 'network', 'tls_inspect'].includes(key))
        continue;
      const raw = single(value);
      if (raw !== undefined) vm.config[key] = raw;
    }
    await this.save();
  }

  /** Sobe o swtpm antes do QEMU quando QEMU_TPM=true (Windows 11). */
  private async startTpm(vm: Vm): Promise<void> {
    if (!config.tpm) return;
    const dir = join(vm.dir, 'tpm');
    const sock = join(vm.dir, 'swtpm.sock');
    await ensureDir(dir);
    await removeFile(sock);
    const child = spawn(
      config.swtpmBin,
      [
        'socket',
        '--tpm2',
        '--tpmstate',
        `dir=${dir}`,
        '--ctrl',
        `type=unixio,path=${sock}`,
        '--log',
        `file=${join(config.logDir, `${vm.vmid}-swtpm.log`)}`,
      ],
      { stdio: 'ignore' },
    );
    if (!child.pid) throw new VmError(`swtpm nao iniciou para a VM ${vm.vmid}`, 500);
    this.tpmProcesses.set(vm.vmid, child);
    child.once('exit', (code) => {
      if (this.tpmProcesses.get(vm.vmid) === child) this.tpmProcesses.delete(vm.vmid);
      if (code !== 0 && code !== null) log.warn(`swtpm da VM ${vm.vmid} saiu (code=${code})`);
    });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (
        await stat(sock)
          .then(() => true)
          .catch(() => false)
      )
        return;
      if (child.exitCode !== null) break;
      await sleep(100);
    }
    child.kill('SIGTERM');
    this.tpmProcesses.delete(vm.vmid);
    throw new VmError(`swtpm nao abriu o socket para a VM ${vm.vmid}`, 500);
  }

  private stopTpm(vmid: number): void {
    const child = this.tpmProcesses.get(vmid);
    if (!child) return;
    this.tpmProcesses.delete(vmid);
    try {
      child.kill('SIGTERM');
    } catch {
      /* ja saiu */
    }
  }

  /** Consoles abertos por VM: com um analista no mouse, o simulado espera. */
  private readonly consoles = new Map<number, number>();
  /** Ate quando o mouse simulado de cada VM anda. */
  private readonly mice = new Map<number, { until: number }>();

  consoleOpened(vmid: number): () => void {
    this.consoles.set(vmid, (this.consoles.get(vmid) ?? 0) + 1);
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      this.consoles.set(vmid, Math.max(0, (this.consoles.get(vmid) ?? 1) - 1));
    };
  }

  /** Mexe no mouse da VM pelos proximos segundos (0 para). Pedir de novo so muda o prazo. */
  startMouse(vmid: number, seconds: number): void {
    const vm = this.get(vmid);
    if (vm.status !== 'running') throw new VmError('a VM nao esta rodando', 409);
    const until = Date.now() + seconds * 1000;
    const current = this.mice.get(vmid);
    if (current) {
      current.until = until;
      return;
    }
    if (!seconds) return;
    const mouse = { until };
    this.mice.set(vmid, mouse);
    const pid = vm.pid;
    void moveMouse(
      async (events) => (await this.qmp(vm)).execute('input-send-event', { events }, 10_000),
      {
        get until() {
          return mouse.until;
        },
        busy: () => (this.consoles.get(vmid) ?? 0) > 0,
        stopped: () => this.vms.get(vmid)?.pid !== pid || vm.status !== 'running',
      },
    ).finally(() => this.mice.delete(vmid));
  }

  /** Os modos que este runner oferece agora. */
  async networkModes(): Promise<NetworkMode[]> {
    const gateway = await stat(config.netgwBin)
      .then((s) => s.isFile())
      .catch(() => false);
    if (!gateway) return ['isolated'];
    if (!config.egressProxy) return ['isolated', 'fake'];
    const up = await fetch(new URL('/health', config.egressProxy), {
      signal: AbortSignal.timeout(3000),
    })
      .then((r) => r.ok)
      .catch(() => false);
    return up ? ['isolated', 'fake', 'internet'] : ['isolated', 'fake'];
  }

  /**
   * Sobe o gateway da rede antes do QEMU, que conecta no socket dele. Se ele cair, a VM fica sem
   * rede: nunca ha um caminho alternativo para fora.
   */
  private async startNetwork(vm: Vm): Promise<void> {
    if ((vm.network ?? 'isolated') === 'isolated') return;
    const dir = join(vm.dir, 'net');
    const sock = join(vm.dir, 'net.sock');
    await ensureDir(dir);
    await removeFile(sock);
    const fd = openSync(join(config.logDir, `${vm.vmid}-net.log`), 'a');
    let child: ChildProcess;
    try {
      child = spawn(
        config.netgwBin,
        [
          `--socket=${sock}`,
          `--dir=${dir}`,
          `--mode=${vm.network}`,
          `--tls=${vm.tlsInspect !== false}`,
          `--guest=192.168.1.${100 + (vm.vmid % 100)}`,
          ...(vm.network === 'internet'
            ? [`--proxy=${config.egressProxy}`, `--dns=${config.egressDns}`]
            : []),
        ],
        { stdio: ['ignore', fd, fd], env: {} },
      );
    } finally {
      closeSync(fd);
    }
    let failure: string | null = null;
    child.once('error', (err) => (failure = reason(err)));
    this.gateways.set(vm.vmid, child);
    child.once('exit', (code, signal) => {
      if (this.gateways.get(vm.vmid) !== child) return;
      this.gateways.delete(vm.vmid);
      if (code !== 0) log.warn(`rede da VM ${vm.vmid} caiu (code=${code} signal=${signal})`);
    });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !failure && child.exitCode === null) {
      const ready = await stat(sock)
        .then(() => true)
        .catch(() => false);
      if (ready) return;
      await sleep(50);
    }
    this.stopNetwork(vm.vmid);
    throw new VmError(`a rede da VM ${vm.vmid} nao subiu${failure ? `: ${failure}` : ''}`, 500);
  }

  private stopNetwork(vmid: number): void {
    const child = this.gateways.get(vmid);
    if (!child) return;
    this.gateways.delete(vmid);
    child.kill('SIGTERM');
  }

  /** Um registro da rede da VM (NETWORK_FILES) ou um arquivo baixado (pelo SHA-256). */
  networkPath(vmid: number, name: string): string | null {
    const vm = this.get(vmid);
    if (/^[0-9a-f]{64}$/.test(name)) return join(vm.dir, 'net', 'files', name);
    const file = NETWORK_FILES[name as keyof typeof NETWORK_FILES];
    return file ? join(vm.dir, 'net', file) : null;
  }

  async start(vmid: number): Promise<string> {
    const vm = this.get(vmid);
    if (vm.status === 'running' && isAlive(vm.pid)) return this.tasks.create();
    await ensureDir(vm.dir);
    qgaClose(join(vm.dir, 'qga.sock'));
    for (const name of ['qmp.sock', 'qga.sock', 'vnc.sock', 'qemu.pid']) {
      await removeFile(join(vm.dir, name));
    }
    if (config.uefi && vm.varsFile) {
      const exists = await stat(vm.varsFile)
        .then(() => true)
        .catch(() => false);
      if (!exists) await copyFile(config.ovmfVars, vm.varsFile).catch(() => undefined);
    }
    await this.startTpm(vm).catch(async (err) => {
      await this.save();
      throw err;
    });
    await this.startNetwork(vm).catch((err: unknown) => {
      this.stopTpm(vmid);
      throw err;
    });
    const args = this.qemuArgs(vm);
    const logFile = join(config.logDir, `${vmid}.log`);
    const fd = openSync(logFile, 'a');
    let child: ChildProcess;
    try {
      child = spawn(config.qemuBin, args, { stdio: ['ignore', fd, fd] });
    } finally {
      closeSync(fd);
    }
    if (!child.pid) {
      this.stopNetwork(vmid);
      throw new VmError(`QEMU nao iniciou para a VM ${vmid}`, 500);
    }
    vm.pid = child.pid;
    vm.startedAt = new Date().toISOString();
    vm.status = 'running';
    this.children.set(vmid, child);
    child.once('exit', (code, signal) => {
      if (this.children.get(vmid) === child) this.children.delete(vmid);
      const current = this.vms.get(vmid);
      if (current) {
        current.status = 'stopped';
        current.pid = null;
        current.startedAt = null;
        void this.save();
      }
      this.qmps.get(vmid)?.destroy();
      this.qmps.delete(vmid);
      this.stopTpm(vmid);
      this.stopNetwork(vmid);
      this.recorders.get(vmid)?.stop();
      log.info(`VM ${vmid} saiu (code=${code ?? '-'} signal=${signal ?? '-'})`);
    });
    await this.save();

    try {
      const qmp = await this.qmp(vm);
      await qmp.waitReady(10_000);
      const status = await qmp.execute<{ status?: string; running?: boolean }>(
        'query-status',
        undefined,
        10_000,
      );
      if (!status.running && status.status !== 'running' && status.status !== 'paused') {
        throw new Error(`QMP reportou ${status.status ?? 'desconhecido'}`);
      }
      await qmp.execute(
        'set_password',
        { protocol: 'vnc', password: vm.vncPassword, connected: 'keep' },
        10_000,
      );
      vm.status = 'running';
      await this.save();
      this.record(vm);
      log.info(`VM ${vmid} iniciada (pid ${child.pid})`);
      return this.tasks.create();
    } catch (err) {
      log.error(`falha ao iniciar a VM ${vmid}`, err);
      this.stopTpm(vmid);
      this.stopNetwork(vmid);
      child.kill('SIGKILL');
      vm.status = 'stopped';
      vm.pid = null;
      await this.save();
      const tail = await readFile(logFile, 'utf8').catch(() => '');
      throw new VmError(
        `QEMU nao subiu para a VM ${vmid}: ${reason(err)}${tail ? ` | ${tail.slice(-500)}` : ''}`,
        500,
      );
    }
  }

  async stop(vmid: number, graceful = true): Promise<string> {
    const vm = this.get(vmid);
    if (vm.status !== 'running' && !isAlive(vm.pid)) {
      vm.status = 'stopped';
      vm.pid = null;
      await this.save();
      return this.tasks.create();
    }
    const child = this.children.get(vmid) ?? null;
    const pid = vm.pid;
    try {
      const qmp = await this.qmp(vm).catch(() => null);
      if (qmp) {
        if (graceful)
          await qmp.execute('system_powerdown', undefined, 10_000).catch(() => undefined);
        else await qmp.execute('quit', undefined, 10_000).catch(() => undefined);
      }
    } catch {
      /* segue para o kill */
    }
    let exited = await waitForExit(child, pid, graceful ? config.stopTimeoutMs : 10_000);
    if (!exited) {
      const qmp = this.qmps.get(vmid);
      await qmp?.execute('quit', undefined, 5_000).catch(() => undefined);
      exited = await waitForExit(child, pid, 10_000);
    }
    if (!exited && pid) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* ja saiu */
      }
      exited = await waitForExit(child, pid, 10_000);
    }
    if (!exited && pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* ja saiu */
      }
      await waitForExit(child, pid, 5_000);
    }
    this.qmps.get(vmid)?.destroy();
    this.qmps.delete(vmid);
    this.children.delete(vmid);
    this.stopTpm(vmid);
    this.stopNetwork(vmid);
    vm.status = 'stopped';
    vm.pid = null;
    vm.startedAt = null;
    await this.save();
    return this.tasks.create();
  }

  async destroy(vmid: number): Promise<string> {
    const vm = this.vms.get(vmid);
    if (!vm) return this.tasks.create();
    await this.stop(vmid, false).catch(() => undefined);
    this.stopTpm(vmid);
    this.stopNetwork(vmid);
    this.recorders.get(vmid)?.stop();
    this.recorders.delete(vmid);
    await rm(vm.dir, { recursive: true, force: true });
    this.vms.delete(vmid);
    await this.save();
    log.info(`VM ${vmid} destruida`);
    return this.tasks.create();
  }

  async status(vmid: number): Promise<Record<string, unknown>> {
    if (vmid === config.templateVmid) {
      if (!(await this.checkTemplate())) throw new VmError(`template ${vmid} nao existe`, 404);
      return { vmid, name: `deeplook-template-${vmid}`, status: 'stopped', template: 1 };
    }
    const vm = this.get(vmid);
    const running = vm.status === 'running' && isAlive(vm.pid);
    if (!running) {
      vm.status = 'stopped';
      vm.pid = null;
    }
    const pid = vm.pid;
    let mem: number | null = null;
    let cpu: number | null = null;
    if (running && pid) {
      mem = await this.processRss(pid);
      cpu = await this.processCpu(pid);
    }
    return {
      vmid,
      name: vm.name,
      status: running ? 'running' : 'stopped',
      qmpstatus: running ? 'running' : 'stopped',
      cpus: vm.cpus,
      mem,
      maxmem: vm.memoryMb * 1024 * 1024,
      cpu,
      netin: null,
      netout: null,
    };
  }

  private async processRss(pid: number): Promise<number | null> {
    try {
      const statm = await readFile(`/proc/${pid}/statm`, 'utf8');
      const resident = Number(statm.split(/\s+/)[1]);
      return Number.isFinite(resident) ? resident * PAGE_SIZE : null;
    } catch {
      return null;
    }
  }

  private async processCpu(pid: number): Promise<number | null> {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      if (close < 0) return null;
      const fields = stat.slice(close + 2).split(/\s+/);
      const utime = Number(fields[11]);
      const stime = Number(fields[12]);
      const starttime = Number(fields[19]);
      const uptime = Number((await readFile('/proc/uptime', 'utf8')).split(/\s+/)[0]);
      if (![utime, stime, starttime, uptime].every(Number.isFinite)) return null;
      const elapsed = uptime - starttime / CLOCK_TICKS;
      if (elapsed <= 0) return 0;
      return Math.min(1, (utime + stime) / CLOCK_TICKS / elapsed);
    } catch {
      return null;
    }
  }

  /** A tela agora, em PPM (o formato do screendump). */
  private async screen(vm: Vm): Promise<Buffer> {
    const qmp = await this.qmp(vm);
    const ppm = join(vm.dir, `screenshot-${Date.now()}-${randomHex(4)}.ppm`);
    try {
      await qmp.execute('screendump', { filename: ppm }, config.screenshotTimeoutMs);
      return await readFile(ppm);
    } finally {
      await removeFile(ppm);
    }
  }

  async screenshot(vmid: number): Promise<Buffer> {
    const vm = this.get(vmid);
    if (vm.status !== 'running') throw new VmError('a VM nao esta rodando', 409);
    try {
      return ppmToPng(await this.screen(vm));
    } catch (err) {
      throw new VmError(`nao foi possivel capturar a tela: ${reason(err)}`, 500);
    }
  }

  /** Grava a tela enquanto a VM esta no ar (src/recorder.ts); religada, continua a mesma gravacao. */
  private record(vm: Vm): void {
    if (!config.recordEveryMs) return;
    const recorder =
      this.recorders.get(vm.vmid) ??
      new Recorder(join(vm.dir, 'recording'), () => this.screen(vm), {
        everyMs: config.recordEveryMs,
        frames: config.recordMaxFrames,
        bytes: config.recordMaxMb * 1024 * 1024,
      });
    this.recorders.set(vm.vmid, recorder);
    recorder.start();
  }

  recording(vmid: number): { now: number; frames: Frame[] } {
    this.get(vmid);
    return { now: Date.now(), frames: this.recorders.get(vmid)?.frames ?? [] };
  }

  async recordingFrame(vmid: number, at: number): Promise<Buffer> {
    const recorder = this.recorders.get(vmid);
    if (!recorder?.frames.some((f) => f.at === at)) throw new VmError('quadro nao existe', 404);
    return readFile(recorder.file(at));
  }

  /** Grava um arquivo dentro da VM, pelo agente. */
  async agentWriteFile(vmid: number, path: string, data: Buffer): Promise<{ size: number }> {
    const vm = this.get(vmid);
    if (vm.status !== 'running') throw new VmError('a VM nao esta rodando', 409);
    const sock = join(vm.dir, 'qga.sock');
    const call = <T>(command: string, args: Record<string, unknown>) =>
      qgaRequest<T>(sock, command, args, config.agentTimeoutMs);
    const handle = await call<number>('guest-file-open', { path, mode: 'wb' });
    try {
      for (let at = 0; at < data.length; at += FILE_CHUNK) {
        const part = data.subarray(at, at + FILE_CHUNK);
        const { count } = await call<{ count: number }>('guest-file-write', {
          handle,
          'buf-b64': part.toString('base64'),
        });
        if (count !== part.length) throw new VmError('o agente gravou so parte do arquivo', 500);
      }
    } finally {
      await call('guest-file-close', { handle }).catch(() => undefined);
    }
    return { size: data.length };
  }

  async vncProxy(vmid: number): Promise<{ port: number; ticket: string; password: string }> {
    const vm = this.get(vmid);
    if (vm.status !== 'running') throw new VmError('a VM nao esta rodando', 409);
    const qmp = await this.qmp(vm);
    vm.vncTicket = `${TICKET_PREFIX}${Date.now().toString(16)}:${randomHex(24)}`;
    vm.vncPassword = vncPassword();
    await qmp.execute(
      'set_password',
      { protocol: 'vnc', password: vm.vncPassword, connected: 'keep' },
      10_000,
    );
    await this.save();
    return { port: vm.vncPort, ticket: vm.vncTicket, password: vm.vncPassword };
  }

  vncTarget(vmid: number, ticket: string): string {
    const vm = this.get(vmid);
    if (!vm.vncTicket || ticket !== vm.vncTicket) throw new VmError('ticket VNC invalido', 403);
    if (vm.status !== 'running') throw new VmError('a VM nao esta rodando', 409);
    return join(vm.dir, 'vnc.sock');
  }

  async agentExec(vmid: number, command: string[]): Promise<{ pid: number }> {
    const vm = this.get(vmid);
    if (vm.status !== 'running') throw new VmError('a VM nao esta rodando', 409);
    if (!command.length) throw new VmError('comando vazio', 400);
    const result = await qgaRequest<{ pid?: number }>(
      join(vm.dir, 'qga.sock'),
      'guest-exec',
      { path: command[0], arg: command.slice(1), 'capture-output': true },
      config.agentTimeoutMs,
    );
    if (!result.pid) throw new VmError('o guest agent nao retornou o pid', 500);
    qgaStarted(join(vm.dir, 'qga.sock'), result.pid);
    return { pid: result.pid };
  }

  async agentStatus(vmid: number, pid: number): Promise<Record<string, unknown>> {
    const vm = this.get(vmid);
    const result = await qgaExecStatus<Record<string, unknown>>(
      join(vm.dir, 'qga.sock'),
      pid,
      config.agentTimeoutMs,
    );
    // O QGA devolve out-data/err-data em Base64; a API entrega o texto ja decodificado
    // e todo o codigo do DeepLook (processos, Sysmon, autorun, memdump) depende disso.
    const decode = (value: unknown): string | undefined =>
      typeof value === 'string' ? Buffer.from(value, 'base64').toString('utf8') : undefined;
    const out = decode(result['out-data']);
    const err = decode(result['err-data']);
    return {
      exited: Boolean(result.exited),
      ...(result.exitcode !== undefined ? { exitcode: result.exitcode } : {}),
      ...(out !== undefined ? { 'out-data': out } : {}),
      ...(err !== undefined ? { 'err-data': err } : {}),
    };
  }

  async agentOsInfo(vmid: number): Promise<{ result: Record<string, unknown> }> {
    const vm = this.get(vmid);
    const result = await qgaRequest<Record<string, unknown>>(
      join(vm.dir, 'qga.sock'),
      'guest-get-osinfo',
      {},
      config.agentTimeoutMs,
    );
    return { result };
  }

  async agentPing(vmid: number): Promise<Record<string, never>> {
    const vm = this.get(vmid);
    await qgaRequest(join(vm.dir, 'qga.sock'), 'guest-ping', {}, 10_000);
    return {};
  }

  async hostStats(): Promise<Record<string, unknown>> {
    const meminfo = await readFile('/proc/meminfo', 'utf8').catch(() => '');
    const value = (key: string) =>
      Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(meminfo)?.[1] ?? 0) * 1024;
    const total = value('MemTotal');
    const available = value('MemAvailable');
    const used = Math.max(0, total - available);
    let rootfs: { used: number; total: number } | null = null;
    try {
      const fs = await statfs(config.dataDir);
      const block = Number(fs.bsize);
      rootfs = {
        used: (Number(fs.blocks) - Number(fs.bfree)) * block,
        total: Number(fs.blocks) * block,
      };
    } catch {
      /* sem statfs */
    }
    const load = os.loadavg()[0];
    const cpus = Math.max(1, os.cpus().length);
    return {
      cpu: Math.min(1, load / cpus),
      memory: { used, total, free: available },
      rootfs: rootfs ?? undefined,
      uptime: Number((await readFile('/proc/uptime', 'utf8').catch(() => '0')).split(/\s+/)[0]),
    };
  }

  isoPathFromVolume(volume: string): string | null {
    const clean = volume.split(',')[0];
    const afterColon = clean.includes(':') ? clean.slice(clean.indexOf(':') + 1) : clean;
    const name = basename(afterColon);
    return name ? join(config.isoDir, safeName(name)) : null;
  }

  isoTarget(filename: string): { name: string; path: string; volume: string } {
    const name = safeName(filename);
    return {
      name,
      path: join(config.isoDir, name),
      volume: `${config.isoStorage}:iso/${name}`,
    };
  }

  async listIsos(): Promise<{ volid: string; content: string; size: number }[]> {
    const names = await readdir(config.isoDir).catch(() => [] as string[]);
    const out: { volid: string; content: string; size: number }[] = [];
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.iso')) continue;
      const info = await stat(join(config.isoDir, name)).catch(() => null);
      if (info?.isFile()) {
        out.push({ volid: `${config.isoStorage}:iso/${name}`, content: 'iso', size: info.size });
      }
    }
    return out;
  }

  async deleteIso(volume: string): Promise<void> {
    const path = this.isoPathFromVolume(volume);
    if (path) await removeFile(path);
  }

  pcapPath(vmid: number): string {
    const vm = this.get(vmid);
    return join(vm.dir, 'traffic.pcap');
  }

  async pcapExists(vmid: number): Promise<boolean> {
    const vm = this.vms.get(vmid);
    if (!vm) return false;
    return stat(join(vm.dir, 'traffic.pcap'))
      .then((s) => s.isFile() && s.size > 0)
      .catch(() => false);
  }

  /** Conta os registros do pcap (header global de 24 bytes + registros de 16 + dados). */
  async pcapPackets(vmid: number): Promise<number> {
    const vm = this.vms.get(vmid);
    if (!vm) return 0;
    const path = join(vm.dir, 'traffic.pcap');
    const handle = await open(path, 'r').catch(() => null);
    if (!handle) return 0;
    try {
      const global = Buffer.alloc(24);
      const first = await handle.read(global, 0, 24, 0);
      if (first.bytesRead < 24) return 0;
      // magic 0xa1b2c3d4 (usec) ou 0xa1b23c4d (nsec), em qualquer ordem.
      const magic = global.readUInt32LE(0);
      if (![0xa1b2c3d4, 0xd4c3b2a1, 0xa1b23c4d, 0x4d3cb2a1].includes(magic)) return 0;
      const bigEndian = magic === 0xd4c3b2a1 || magic === 0x4d3cb2a1;
      const size = Number((await stat(path)).size);
      let offset = 24;
      let packets = 0;
      const header = Buffer.alloc(16);
      while (offset + 16 <= size) {
        const read = await handle.read(header, 0, 16, offset);
        if (read.bytesRead < 16) break;
        const incl = bigEndian ? header.readUInt32BE(8) : header.readUInt32LE(8);
        offset += 16 + incl;
        if (incl <= 0 || offset > size + 16) break;
        packets += 1;
        // Pcap com muitos pacotes: nao vale varrer 200 MB para a tela; o Suricata le o arquivo.
        if (packets >= 1_000_000) break;
      }
      return packets;
    } finally {
      await handle.close();
    }
  }

  /** A confirmacao de que o QEMU ainda esta de pe, usada pelo health. */
  async health(): Promise<{
    ok: boolean;
    template: boolean;
    vms: number;
    kvm: boolean;
    detail: string;
  }> {
    const template = await this.checkTemplate();
    const kvm = await stat('/dev/kvm')
      .then(() => true)
      .catch(() => false);
    return {
      ok: template && kvm,
      template,
      vms: this.vms.size,
      kvm,
      detail: !kvm ? 'sem /dev/kvm' : !template ? `template ausente: ${config.templatePath}` : 'ok',
    };
  }
}

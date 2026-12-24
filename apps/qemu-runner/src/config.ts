import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Configuracao do runner. As variaveis QEMU_* sao do runner e a API do DeepLook usa a mesma
 * API de controle que este servico implementa.
 */

function text(name: string, fallback = ''): string {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}

function integer(name: string, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} deve ser um inteiro entre ${min} e ${max} (recebido: ${raw})`);
  }
  return value;
}

function boolean(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'true' || raw === '1' || raw === 'yes') return true;
  if (raw === 'false' || raw === '0' || raw === 'no') return false;
  throw new Error(`${name} deve ser true ou false (recebido: ${raw})`);
}

function firstExisting(paths: string[]): string {
  return paths.find((path) => existsSync(path)) ?? paths[0];
}

const dataDir = text('QEMU_DATA_DIR', '/var/lib/deeplook');
const uefi = boolean('QEMU_UEFI', true);

export const config = {
  host: text('QEMU_HOST', '0.0.0.0'),
  port: integer('QEMU_PORT', 8006, 1, 65535),
  node: text('QEMU_NODE', 'qemu'),
  dataDir,
  templateVmid: integer('QEMU_TEMPLATE_VMID', 1000),
  profile: text('QEMU_PROFILE', 'dell-precision-5810'),
  templatesDir: text('QEMU_TEMPLATES_DIR', join(dataDir, 'templates')),
  templatePath: text('QEMU_TEMPLATE_PATH', join(dataDir, 'templates', 'windows.qcow2')),
  templateVars: text('QEMU_TEMPLATE_VARS', join(dataDir, 'templates', 'OVMF_VARS.fd')),
  isoStorage: text('QEMU_ISO_STORAGE', 'local'),
  isoDir: join(dataDir, 'iso'),
  vmDir: join(dataDir, 'vms'),
  stateFile: join(dataDir, 'state.json'),
  logDir: join(dataDir, 'logs'),

  user: text('QEMU_RUNNER_USER', 'deeplook'),
  password: text('QEMU_RUNNER_PASSWORD', ''),
  /** Token dos endpoints internos de captura (fora da API de controle). */
  token: text('QEMU_RUNNER_TOKEN', text('QEMU_RUNNER_PASSWORD', '')),

  qemuBin: text('QEMU_BIN', 'qemu-system-x86_64'),
  qemuImg: text('QEMU_IMG', 'qemu-img'),
  machine: text('QEMU_MACHINE', 'q35'),
  cpuModel: text('QEMU_CPU_MODEL', 'host'),
  /** Flags extras do -cpu, separadas por virgula. */
  cpuFlags: text('QEMU_CPU_FLAGS', ''),
  cpus: integer('QEMU_CPUS', 8, 1, 64),
  /** Topologia opcional; 0 = um core por vCPU. */
  cpuCores: integer('QEMU_CPU_CORES', 0, 0, 64),
  cpuThreads: integer('QEMU_CPU_THREADS', 0, 0, 2),
  memoryMb: integer('QEMU_MEMORY_MB', 4096, 256, 262144),
  diskModel: text('QEMU_DISK_MODEL', 'Samsung SSD 870 EVO 500GB'),
  macPrefix: text('QEMU_MAC_PREFIX', 'B8:2A:72'),
  allowEgress: boolean('QEMU_ALLOW_EGRESS', false),
  /** Gateway da rede simulada (gateway/, em Go); um processo por VM. */
  netgwBin: text('QEMU_NETGW_BIN', '/opt/netgw/netgw'),
  /** Proxy CONNECT de saida (servico sandbox-egress). Vazio = sem o modo "internet". */
  egressProxy: text('QEMU_EGRESS_PROXY', ''),
  /** Servidor DNS do modo "internet", por TCP e pelo proxy. */
  egressDns: text('QEMU_EGRESS_DNS', '1.1.1.1:53'),
  capture: boolean('QEMU_CAPTURE', true),
  uefi,
  ovmfCode: text(
    'QEMU_OVMF_CODE',
    firstExisting([
      '/usr/share/OVMF/OVMF_CODE_4M.fd',
      '/usr/share/OVMF/OVMF_CODE.fd',
      '/usr/share/ovmf/OVMF.fd',
    ]),
  ),
  ovmfVars: text(
    'QEMU_OVMF_VARS',
    firstExisting(['/usr/share/OVMF/OVMF_VARS_4M.fd', '/usr/share/OVMF/OVMF_VARS.fd']),
  ),
  tpm: boolean('QEMU_TPM', false),
  swtpmBin: text('QEMU_SWTPM_BIN', 'swtpm'),
  bootOrder: text('QEMU_BOOT_ORDER', 'c'),
  qemuSandbox: boolean('QEMU_SANDBOX', true),
  startTimeoutMs: integer('QEMU_START_TIMEOUT_S', 90, 5, 900) * 1000,
  stopTimeoutMs: integer('QEMU_STOP_TIMEOUT_S', 30, 5, 600) * 1000,
  screenshotTimeoutMs: integer('QEMU_SCREENSHOT_TIMEOUT_S', 60, 5, 600) * 1000,
  /** Gravacao da tela: um quadro por mudanca, a cada tantos segundos (0 desliga). */
  recordEveryMs: integer('QEMU_RECORD_EVERY_S', 2, 0, 60) * 1000,
  recordMaxFrames: integer('QEMU_RECORD_MAX_FRAMES', 200, 10, 2000),
  recordMaxMb: integer('QEMU_RECORD_MAX_MB', 32, 1, 1024),
  agentTimeoutMs: integer('QEMU_AGENT_TIMEOUT_S', 45, 5, 600) * 1000,
  maxIsoMb: integer('QEMU_MAX_ISO_MB', 1024, 1, 65536),
  /** SMBIOS opcional: string com os argumentos -smbios, ex.: "type=1,manufacturer=Dell Inc.".
   *  Separar por ponto e virgula evita ambiguidade com as virgulas do proprio -smbios. */
  smbios: text(
    'QEMU_SMBIOS',
    'type=0,vendor=Dell Inc.,version=A34,date=05/13/2020;type=1,manufacturer=Dell Inc.,product=Precision Tower 5810,version=1.0,serial=4F2KJ53,sku=0A1B,family=Precision;type=2,manufacturer=Dell Inc.,product=0H4X6N,version=A01,serial=4F2KJ53;type=3,manufacturer=Dell Inc.,version=1.0,serial=4F2KJ53,asset=0A1B;type=4,sock_pfx=CPU0,manufacturer=Intel(R) Corporation,version=Intel(R) Xeon(R) CPU E5-2667 v4 @ 3.20GHz,serial=Not Specified,asset=Not Specified,part=Not Specified,max-speed=3200,current-speed=3200;type=11,value=Dell System;type=17,loc_pfx=DIMM,manufacturer=Samsung,serial=12345678,asset=Not Specified,part=M378A2K43CB1-CTD,speed=2400',
  ),
  uuidPrefix: text('QEMU_UUID_PREFIX', ''),
};

if (!config.password) {
  // Sem senha, qualquer container na rede do sandbox controlaria as VMs. Falhar cedo e melhor.
  throw new Error('QEMU_RUNNER_PASSWORD e obrigatoria (a API usa a mesma em QEMU_RUNNER_PASSWORD)');
}

if (config.templatePath && !existsSync(config.templatePath)) {
  // Nao e fatal: o health check mostra o que falta e a API nao abre ambientes. O runner sobe para
  // permitir preparar o template com o proprio container.
  console.warn(`[qemu-runner] template ainda ausente: ${config.templatePath}`);
}

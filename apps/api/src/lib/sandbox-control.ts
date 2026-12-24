import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

import { env, sandboxMock } from '../env';
import { type GuestOs, guestOs } from './sandbox-linux';
import { controlMock, mockNetwork, mockScreenshot, mockUploadIso } from './sandbox-mock';

export class SandboxControlError extends Error {
  /** Status que a API do DeepLook devolve (502/504). */
  status: number;
  /** Status HTTP devolvido pelo runner, quando a falha veio de uma resposta dele. */
  controlStatus: number | null;

  constructor(message: string, status = 502, controlStatus: number | null = null) {
    super(message);
    this.name = 'SandboxControlError';
    this.status = status;
    this.controlStatus = controlStatus;
  }
}

export type ControlMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

interface ControlRequestOptions {
  method?: ControlMethod;
  body?: Record<string, unknown>;
  timeoutMs?: number;
}

interface Ticket {
  cookie: string;
  csrf: string;
  expiresAt: number;
}

interface RawResponse {
  status: number;
  body: Buffer;
}

let cachedTicket: Ticket | null = null;

export function apiBase(): string {
  return env.SANDBOX_CONTROL_URL.replace(/\/+$/, '');
}

export function controlNode(): string {
  return env.SANDBOX_NODE;
}

/** Perfis instalados no runner (diretorios templates/<id>/ com disco e NVRAM). */
export interface RunnerProfile {
  id: string;
  active: boolean;
  os: GuestOs;
}

export async function runnerProfiles(): Promise<RunnerProfile[]> {
  if (sandboxMock) {
    return [{ id: env.QEMU_PROFILE, active: true, os: 'windows' }, ...mockNetwork.profiles];
  }
  const res = await fetch(`${apiBase()}/runner/profiles`, {
    headers: { authorization: `Bearer ${env.QEMU_RUNNER_TOKEN}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new SandboxControlError(`o runner respondeu HTTP ${res.status} ao listar os perfis.`);
  }
  type Raw = { id?: string; active?: boolean; os?: string };
  const json = (await res.json()) as { data?: { profiles?: Raw[] }; profiles?: Raw[] };
  const list = json.data?.profiles ?? json.profiles ?? [];
  return list
    .filter((p): p is Raw & { id: string } => Boolean(p.id))
    .map((p) => ({
      id: p.id,
      active: p.active === true,
      os: guestOs(p.os),
    }));
}

/** GET nos endpoints internos do runner (fora da API de controle), autenticado por token. */
const runnerGet = (path: string, timeoutMs: number) =>
  fetch(`${apiBase()}${path}`, {
    headers: { authorization: `Bearer ${env.QEMU_RUNNER_TOKEN}` },
    signal: AbortSignal.timeout(timeoutMs),
  });

const NETWORK_MODES = ['isolated', 'fake', 'internet'] as const;

let modesCache: { at: number; modes: (typeof NETWORK_MODES)[number][] } | null = null;

/**
 * Os modos de rede do runner; um runner antigo, ou fora do ar, so tem o isolado. Guardado por alguns
 * segundos: o painel da amostra pergunta a cada atualizacao.
 */
export async function runnerNetworkModes(): Promise<(typeof NETWORK_MODES)[number][]> {
  if (sandboxMock) return [...mockNetwork.modes];
  if (modesCache && Date.now() - modesCache.at < 15_000) return modesCache.modes;
  const modes = await runnerGet('/runner/network', 5000)
    .then(async (r) =>
      r.ok ? ((await r.json()) as { data?: { modes?: string[] } }).data?.modes : null,
    )
    .catch(() => null);
  const known = NETWORK_MODES.filter((m) => m === 'isolated' || modes?.includes(m));
  modesCache = { at: Date.now(), modes: known };
  return known;
}

/**
 * Um registro da rede da VM: 'events', 'ca', 'keys' ou um arquivo baixado (pelo SHA-256), a partir
 * de `offset`. Null se nao existe.
 */
export async function runnerNetworkFile(
  vmid: number,
  name: string,
  offset = 0,
): Promise<Buffer | null> {
  if (sandboxMock) return mockNetwork.files.get(name)?.subarray(offset) ?? null;
  const res = await runnerGet(`/runner/vms/${vmid}/network/${name}?offset=${offset}`, 120_000);
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new SandboxControlError(`o runner respondeu HTTP ${res.status} aos registros de rede.`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/** Grava um arquivo dentro da VM, pelo agente. */
export async function runnerFileWrite(vmid: number, path: string, data: Buffer): Promise<void> {
  if (sandboxMock) {
    mockNetwork.sent.push({ path, data });
    return;
  }
  const res = await fetch(`${apiBase()}/runner/vms/${vmid}/file?path=${encodeURIComponent(path)}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.QEMU_RUNNER_TOKEN}`,
      'content-type': 'application/octet-stream',
    },
    body: new Uint8Array(data),
    signal: AbortSignal.timeout(10 * 60_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new SandboxControlError(
      `o runner respondeu HTTP ${res.status} ao envio do arquivo: ${text.slice(0, 160)}`,
    );
  }
}

/** Usuario simulado: o runner mexe no mouse da VM pelos proximos segundos (0 para). */
export async function runnerMouse(vmid: number, seconds: number): Promise<void> {
  if (sandboxMock) {
    mockNetwork.mouse.push({ vmid, seconds });
    return;
  }
  const res = await fetch(`${apiBase()}/runner/vms/${vmid}/mouse?seconds=${seconds}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.QEMU_RUNNER_TOKEN}` },
    signal: AbortSignal.timeout(15_000),
  });
  await res.body?.cancel();
  if (!res.ok) throw new SandboxControlError(`o runner respondeu HTTP ${res.status} ao mouse.`);
}

export function verifyControlTls(): boolean {
  return env.SANDBOX_VERIFY_TLS === 'true';
}

/**
 * Ticket do runner.
 * Endpoints de console (vncproxy/vncwebsocket) NAO aceitam API token, entao
 * autenticamos com um usuario dedicado e mantemos o ticket em cache.
 */
async function getTicket(force = false): Promise<Ticket> {
  if (!force && cachedTicket && cachedTicket.expiresAt > Date.now() + 60_000) {
    return cachedTicket;
  }

  const form = new URLSearchParams({
    username: env.SANDBOX_USER,
    password: env.SANDBOX_PASSWORD,
  });

  const res = await httpRequest(
    'POST',
    '/api2/json/access/ticket',
    { 'Content-Type': 'application/x-www-form-urlencoded' },
    form.toString(),
    20_000,
  );

  const json = parseJson(res.body) as {
    data?: { ticket?: string; CSRFPreventionToken?: string };
  } | null;
  const ticket = json?.data?.ticket;
  const csrf = json?.data?.CSRFPreventionToken;

  if (res.status >= 400 || !ticket || !csrf) {
    throw new SandboxControlError(
      `Falha ao autenticar no runner (HTTP ${res.status}). Confira QEMU_RUNNER_USER e QEMU_RUNNER_PASSWORD.`,
    );
  }

  cachedTicket = {
    // O valor vai cru: o ticket do runner ja e seguro em cookie e o runner nao
    // espera percent-encoding aqui.
    cookie: `DeepLookAuthCookie=${ticket}`,
    csrf,
    expiresAt: Date.now() + 100 * 60_000, // tickets do runner valem ~2h
  };

  return cachedTicket;
}

export async function controlAuth(): Promise<{ cookie: string; csrf: string }> {
  const t = await getTicket();
  return { cookie: t.cookie, csrf: t.csrf };
}

function formEncode(body: Record<string, unknown>): string {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined || value === null) continue;
    // Lista (ex.: o comando do agent/exec, programa + argumentos): o runner le a chave repetida.
    if (Array.isArray(value)) {
      for (const item of value) form.append(key, String(item));
      continue;
    }
    form.append(key, typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
  }
  return form.toString();
}

function parseJson(buf: Buffer): unknown {
  const text = buf.toString('utf8');
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * O 403 do runner nao diz o que falta em todo endpoint (o clone, por exemplo,
 * responde so "Permission check failed"). A dica aponta o passo provavel.
 */
function permissionHint(path: string): string {
  if (path.endsWith('/clone')) {
    return 'Confira o template, o VMID de destino e o espaco no storage do overlay.';
  }
  if (path.endsWith('/upload')) {
    return 'Confira o storage da ISO (QEMU_ISO_STORAGE) e o tamanho do arquivo.';
  }
  if (path.endsWith('/config')) {
    return 'Confira as opcoes de hardware do template e o VMID alvo.';
  }
  if (path.endsWith('/status/current')) {
    return 'Confira se o VMID existe e o runner esta saudavel.';
  }
  if (path.includes('/status/')) {
    return 'Confira o estado da VM e o runner.';
  }
  if (path.includes('/tasks/')) {
    return 'Confira o ID da task no runner.';
  }
  return '';
}

function errorMessage(
  method: ControlMethod,
  path: string,
  status: number,
  json: unknown,
  fallback: string,
): string {
  const body = json as { errors?: Record<string, string>; message?: unknown } | null;
  const errors = body?.errors;
  if (errors) {
    const parts = Object.entries(errors).map(([field, msg]) => `${field}: ${msg}`);
    if (parts.length) return `Runner: ${parts.join(' | ')} (${method} ${path})`;
  }
  const control = typeof body?.message === 'string' ? body.message.trim() : '';
  const detail = control || fallback.trim().slice(0, 200);
  const detailText = detail ? ` (${detail})` : '';
  // Opcao do template que o runner nao aceita: o clone nao passa sem ajuste.
  const rootOnly = /only root can set '([\w.-]+)'/.exec(detail)?.[1];
  const hint = rootOnly
    ? `o template tem '${rootOnly}', que o runner nao aceita. Tire a opcao do template ou use outro template.`
    : status === 403
      ? permissionHint(path)
      : '';
  const base = `Runner respondeu HTTP ${status} em ${method} ${path}${detailText}.`;
  // A dica depois de um rotulo fixo: o detalhe do runner costuma ter ponto (ex.: VM.Clone), e a
  // traducao da mensagem (lib/error-language.ts) precisa achar onde a dica comeca.
  return hint ? `${base} Permissões: ${hint}` : base;
}

function httpRequest(
  method: ControlMethod,
  path: string,
  headers: Record<string, string>,
  body?: string | Readable,
  // Com a VM lenta, o runner tambem demora a responder.
  timeoutMs = 60_000 * Math.max(1, env.SANDBOX_GUEST_TIMEOUT_S / 45),
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const base = new URL(apiBase());
    const isHttps = base.protocol === 'https:';
    const lib = isHttps ? https : http;

    // Num DELETE, o Node nao declara o corpo sozinho, e o runner o leria como outra requisicao (400).
    const sent =
      typeof body === 'string'
        ? { ...headers, 'Content-Length': String(Buffer.byteLength(body)) }
        : headers;
    const req = lib.request(
      {
        protocol: base.protocol,
        hostname: base.hostname,
        port: base.port || (isHttps ? 443 : 80),
        path,
        method,
        headers: sent,
        rejectUnauthorized: verifyControlTls(),
        timeout: timeoutMs,
      } as https.RequestOptions,
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      },
    );

    req.on('timeout', () => {
      req.destroy(new SandboxControlError('Timeout ao falar com o runner.', 504));
    });
    req.on('error', (err) => reject(err));

    if (body === undefined) {
      req.end();
    } else if (typeof body === 'string') {
      req.end(body);
    } else {
      body.on('error', (err) => req.destroy(err));
      body.pipe(req);
    }
  });
}

/** Chama a API de controle do runner e devolve o campo `data`. */
/**
 * Protecao do template (pedido do dono): nada que mude o estado do template sai daqui. No template
 * so se faz GET e o clone; apagar, ligar, desligar, reconfigurar ou migrar e recusado antes de
 * chegar ao runner. A checagem e pelo QEMU_TEMPLATE_VMID; o apagar de qualquer VM ainda
 * confere, no proprio runner, se ela nao e um template.
 */
export class TemplateProtectedError extends SandboxControlError {}

function vmTarget(path: string): { vmid: number; rest: string } | null {
  const m = /\/qemu\/(\d+)(\/[^?]*)?(?:\?.*)?$/.exec(path);
  return m ? { vmid: Number(m[1]), rest: m[2] ?? '' } : null;
}

function guardTemplate(path: string, method: ControlMethod): void {
  if (method === 'GET') return;
  const target = vmTarget(path);
  if (!target || !env.SANDBOX_TEMPLATE_VMID || target.vmid !== env.SANDBOX_TEMPLATE_VMID) return;
  if (method === 'POST' && target.rest === '/clone') return;
  throw new TemplateProtectedError(
    `recusado: o template (VM ${target.vmid}) é protegido; só leitura e clone`,
    409,
  );
}

/** Antes de apagar uma VM: ela nao pode ser um template (flag `template` na configuracao). */
async function guardDelete(path: string, method: ControlMethod): Promise<void> {
  const target = vmTarget(path);
  if (method !== 'DELETE' || !target || target.rest !== '') return;
  const node = /\/nodes\/([^/]+)\//.exec(path)?.[1] ?? controlNode();
  const config = await control<{ template?: number | string }>(
    `/nodes/${node}/qemu/${target.vmid}/config`,
  );
  if (config?.template && String(config.template) !== '0') {
    throw new TemplateProtectedError(
      `recusado: a VM ${target.vmid} é um template e não é apagada`,
      409,
    );
  }
}

export async function control<T>(path: string, opts: ControlRequestOptions = {}): Promise<T> {
  const method = opts.method ?? 'GET';
  guardTemplate(path, method);
  await guardDelete(path, method);

  if (sandboxMock) return (await controlMock(path, method, opts.body)) as T;

  const call = async (retry: boolean): Promise<T> => {
    const ticket = await getTicket(retry);
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Cookie: ticket.cookie,
    };
    // O runner exige o CSRFPreventionToken em TODA requisicao que muda estado
    // (POST/PUT/DELETE), mesmo quando nao ha corpo. Sem ele, responde 401.
    if (method !== 'GET') headers.CSRFPreventionToken = ticket.csrf;

    let body: string | undefined;
    if (opts.body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = formEncode(opts.body);
    } else if (method !== 'GET') {
      // Garante Content-Length: 0 em POST/PUT/DELETE sem corpo.
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = '';
    }

    const res = await httpRequest(method, `/api2/json${path}`, headers, body, opts.timeoutMs);
    const json = parseJson(res.body);

    // Ticket expirado no meio do caminho: renova e tenta uma vez.
    if (res.status === 401 && !retry) return call(true);

    if (res.status >= 400 || (json as { errors?: unknown } | null)?.errors) {
      throw new SandboxControlError(
        errorMessage(method, path, res.status, json, res.body.toString('utf8')),
        502,
        res.status,
      );
    }
    return ((json as { data?: unknown } | null)?.data ?? null) as T;
  };

  return call(false);
}

/** Igual a `control`, mas devolve o corpo cru (ex.: screenshot PNG do console). */
export async function controlRaw(
  path: string,
  opts: ControlRequestOptions = {},
): Promise<{ status: number; body: Buffer; contentType: string }> {
  const method = opts.method ?? 'GET';
  guardTemplate(path, method);
  await guardDelete(path, method);
  if (sandboxMock) {
    return { status: 200, body: mockScreenshot(), contentType: 'image/png' };
  }

  const ticket = await getTicket();
  const headers: Record<string, string> = { Cookie: ticket.cookie };
  // CSRF obrigatorio em POST/PUT/DELETE, mesmo sem corpo (senao o runner responde 401).
  if (method !== 'GET') headers.CSRFPreventionToken = ticket.csrf;
  let body: string | undefined;
  if (opts.body) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = formEncode(opts.body);
  } else if (method !== 'GET') {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = '';
  }
  const res = await httpRequest(method, `/api2/json${path}`, headers, body);
  return { status: res.status, body: res.body, contentType: 'image/png' };
}

/**
 * Sobe um ISO para o storage do runner com multipart em streaming
 * (nao carrega a amostra inteira em memoria). Devolve o UPID da task.
 */
export async function uploadIso(filename: string, source: Readable, size: number): Promise<string> {
  if (sandboxMock) return mockUploadIso(filename, size);

  // Uma chamada autenticada antes do stream renova o ticket se o cache estiver velho (o `control`
  // ja repete no 401); o multipart nao pode ser refeito depois de enviado.
  await control('/version').catch(() => undefined);
  const ticket = await getTicket();
  const boundary = `----deeplook${randomUUID().replace(/-/g, '')}`;
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="content"\r\n\r\niso\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="filename"; filename="${filename}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);

  const payload = Readable.from(
    (async function* stream() {
      yield head;
      for await (const chunk of source) yield chunk as Buffer;
      yield tail;
    })(),
  );

  const uploadPath = `/nodes/${controlNode()}/storage/${env.SANDBOX_ISO_STORAGE}/upload`;
  const res = await httpRequest(
    'POST',
    `/api2/json${uploadPath}`,
    {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(head.length + size + tail.length),
      Cookie: ticket.cookie,
      CSRFPreventionToken: ticket.csrf,
    },
    payload,
    60 * 60_000,
  );

  const json = parseJson(res.body);
  if (res.status >= 400) {
    throw new SandboxControlError(
      errorMessage('POST', uploadPath, res.status, json, res.body.toString('utf8')),
      502,
      res.status,
    );
  }
  const upid = (json as { data?: string } | null)?.data;
  if (!upid) throw new SandboxControlError('Runner nao retornou a task do upload do ISO.');
  return upid;
}

/** Aguarda uma task do runner terminar (clone/start/upload...). */
export async function waitTask(upid: string, timeoutMs = 10 * 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = await control<{ status: string; exitstatus?: string }>(
      `/nodes/${controlNode()}/tasks/${encodeURIComponent(upid)}/status`,
    );
    if (status?.status === 'stopped') {
      if (status.exitstatus && status.exitstatus !== 'OK') {
        // A task que falha por permissao nao melhora com outra tentativa: marca 403
        // para o chamador (ex.: o clone) nao cair no fallback de copia cheia.
        const denied = /permission check failed/i.test(status.exitstatus);
        throw new SandboxControlError(
          `Task do runner terminou com erro: ${status.exitstatus}`,
          502,
          denied ? 403 : null,
        );
      }
      return;
    }
    if (Date.now() > deadline) {
      throw new SandboxControlError('Timeout aguardando a task do runner.', 504);
    }
    await sleep(1000);
  }
}

/**
 * Cria o proxy VNC da VM e devolve porta, ticket e a senha do console.
 * O runner exige auth VNC (tipo 2) no vncwebsocket: a senha vem do proprio
 * vncproxy e e usada pelo noVNC no handshake (RFB.genDES).
 */
export async function createVncProxy(
  vmid: number,
): Promise<{ port: number; ticket: string; password: string }> {
  const data = await control<{ port?: number; ticket?: string; password?: string }>(
    `/nodes/${controlNode()}/qemu/${vmid}/vncproxy`,
    { method: 'POST', body: { websocket: true } },
  );
  if (!data?.port || !data?.ticket) {
    throw new SandboxControlError('Runner nao retornou porta/ticket do console.');
  }
  // Sem senha explicita o runner usa o inicio do ticket (VNC limita a 8 chars).
  const password = data.password || data.ticket.slice(0, 8);
  return { port: data.port, ticket: data.ticket, password };
}

/** URL do websocket do console (usada apenas no backend). */
export function consoleWsUrl(vmid: number, port: number, ticket: string): string {
  const base = apiBase().replace(/^http/, 'ws');
  const query = new URLSearchParams({ port: String(port), vncticket: ticket });
  return `${base}/api2/json/nodes/${controlNode()}/qemu/${vmid}/vncwebsocket?${query.toString()}`;
}

/** Origem do runner (proxies podem validar o header Origin no upgrade). */
export function controlOrigin(): string {
  return apiBase();
}

/** Checagem de saude usada pelo endpoint /api/sandbox/health. */
export async function controlVersion(): Promise<string> {
  const data = await control<{ version?: string; release?: string }>('/version');
  return data?.version
    ? `${data.version}${data.release ? `-${data.release}` : ''}`
    : 'desconhecida';
}

export async function templateExists(vmid: number): Promise<boolean> {
  try {
    await control<unknown>(`/nodes/${controlNode()}/qemu/${vmid}/status/current`);
    return true;
  } catch {
    return false;
  }
}

export async function storageSupportsIso(storage: string): Promise<boolean> {
  const data = await control<{ content?: string }>(
    `/nodes/${controlNode()}/storage/${storage}/status`,
  );
  return (data?.content ?? '').split(',').includes('iso');
}

import { createHmac } from 'node:crypto';
import { createReadStream, createWriteStream, type WriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import Busboy from 'busboy';

import { config } from './config';
import { log, reason } from './log';
import { QemuRunner, VmError } from './qemu';
import { attachVnc } from './vnc';

// Ticket estavel (derivado da senha) para o cache de ~100 min da API sobreviver a um restart do
// runner. A senha ja e o segredo compartilhado; trocar a senha invalida o ticket antigo.
const TICKET = `SANDBOX:qemu:${createHmac('sha256', config.password).update('control-ticket').digest('hex')}`;
const CSRF = createHmac('sha256', config.password).update('control-csrf').digest('hex');
const MAX_FORM = 16 * 1024 * 1024;
/** Arquivo que o analista manda para dentro da VM. */
const MAX_FILE = 128 * 1024 * 1024;

type Form = Record<string, string | string[]>;

function json(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify({ data });
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function error(res: ServerResponse, status: number, message: string): void {
  const body = JSON.stringify({ data: null, message, errors: { message } });
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    out[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return out;
}

function authorized(req: IncomingMessage): boolean {
  if (parseCookies(req).DeepLookAuthCookie !== TICKET) return false;
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  return req.headers.csrfpreventiontoken === CSRF;
}

function readBody(req: IncomingMessage, limit = MAX_FORM): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('corpo grande demais'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseForm(body: Buffer): Form {
  const out: Form = {};
  const params = new URLSearchParams(body.toString('utf8'));
  for (const [key, value] of params) {
    const current = out[key];
    if (current === undefined) out[key] = value;
    else if (Array.isArray(current)) current.push(value);
    else out[key] = [current, value];
  }
  return out;
}

function single(form: Form, key: string): string | undefined {
  const value = form[key];
  return Array.isArray(value) ? value.at(-1) : value;
}

function commandFrom(form: Form): string[] {
  const value = form.command;
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}

function nodePath(path: string): { rest: string } | null {
  const match = /^\/api2\/json\/nodes\/[^/]+(\/.*)?$/.exec(path);
  return match ? { rest: match[1] ?? '' } : null;
}

function isRunnerToken(req: IncomingMessage): boolean {
  const header = req.headers.authorization ?? '';
  return header === `Bearer ${config.token}`;
}

async function handleUpload(
  req: IncomingMessage,
  res: ServerResponse,
  runner: QemuRunner,
): Promise<void> {
  let target: { name: string; path: string; volume: string } | null = null;
  let writeDone: Promise<void> | null = null;
  let failure: string | null = null;

  const bb = Busboy({
    headers: req.headers,
    limits: { files: 1, fileSize: config.maxIsoMb * 1024 * 1024, fields: 10 },
  });

  bb.on('file', (name, file, info) => {
    if (target) {
      file.resume();
      return;
    }
    const filename = info.filename || name || `upload-${Date.now()}.iso`;
    target = runner.isoTarget(filename);
    const fs = awaitableStream(target.path);
    writeDone = fs.done;
    file.on('limit', () => {
      failure = `ISO acima de ${config.maxIsoMb} MB`;
      file.unpipe(fs.stream);
      fs.stream.destroy(new Error(failure));
    });
    file.pipe(fs.stream);
  });
  bb.on('field', (name, value) => {
    if (name === 'filename' && !target) target = runner.isoTarget(value);
  });
  bb.on('error', (err) => {
    failure = reason(err);
    if (!res.headersSent) error(res, 400, `upload invalido: ${failure}`);
  });
  bb.on('close', () => {
    void (async () => {
      try {
        if (writeDone) await writeDone;
        if (failure) {
          if (!res.headersSent) error(res, 413, failure);
          return;
        }
        if (!target) {
          if (!res.headersSent) error(res, 400, 'upload sem arquivo');
          return;
        }
        if (!res.headersSent) json(res, 200, runner.tasks.create());
      } catch (err) {
        if (!res.headersSent) error(res, 500, `falha ao gravar o ISO: ${reason(err)}`);
      }
    })();
  });
  req.pipe(bb);
}

/** Stream de escrita com uma promessa de conclusao (o busboy fecha antes do disco). */
function awaitableStream(path: string): { stream: WriteStream; done: Promise<void> } {
  const stream = createWriteStream(path, { flags: 'w' });
  const done = new Promise<void>((resolve, reject) => {
    stream.once('finish', resolve);
    stream.once('error', reject);
  });
  return { stream, done };
}

export async function createServer(runner: QemuRunner): Promise<http.Server> {
  await runner.ready;
  const server = http.createServer((req, res) => {
    void route(req, res, runner).catch((err: unknown) => {
      const status = err instanceof VmError ? err.status : 500;
      log.error(`${req.method} ${req.url}`, err);
      if (!res.headersSent) error(res, status, reason(err));
      else res.destroy();
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  attachVnc(server, runner);
  return server;
}

async function route(req: IncomingMessage, res: ServerResponse, runner: QemuRunner): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://runner');
  const path = url.pathname;

  if (path === '/runner/health') {
    json(res, 200, await runner.health());
    return;
  }
  if (path === '/health') {
    json(res, 200, { ok: true });
    return;
  }

  if (path.startsWith('/runner/')) {
    if (!isRunnerToken(req)) {
      error(res, 401, 'token do runner invalido');
      return;
    }
    const pcap = /^\/runner\/vms\/(\d+)\/pcap$/.exec(path);
    if (pcap && req.method === 'GET') {
      const vmid = Number(pcap[1]);
      const file = runner.pcapPath(vmid);
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) {
        error(res, 404, 'pcap ainda nao existe');
        return;
      }
      const packets = await runner.pcapPackets(vmid);
      res.writeHead(200, {
        'content-type': 'application/vnd.tcpdump.pcap',
        'content-length': info.size,
        'x-packets': String(packets),
        'x-truncated': 'false',
        'cache-control': 'no-store',
      });
      createReadStream(file).pipe(res);
      return;
    }
    // Registros da rede da VM (gateway/): events, ca, keys ou um arquivo baixado, pelo SHA-256.
    // ?offset= pede so o que veio depois.
    const net = /^\/runner\/vms\/(\d+)\/network\/([0-9a-z]+)$/.exec(path);
    if (net && req.method === 'GET') {
      const file = runner.networkPath(Number(net[1]), net[2]);
      const info = file ? await stat(file).catch(() => null) : null;
      if (!file || !info?.isFile()) {
        error(res, 404, 'registro de rede inexistente');
        return;
      }
      const offset = Math.min(Math.max(0, Number(url.searchParams.get('offset')) || 0), info.size);
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': info.size - offset,
        'cache-control': 'no-store',
      });
      if (offset === info.size) res.end();
      // O arquivo pode crescer durante a leitura: so vai o que foi anunciado.
      else createReadStream(file, { start: offset, end: info.size - 1 }).pipe(res);
      return;
    }
    // Usuario simulado: mexe no mouse por ?seconds= (0 para).
    const mouse = /^\/runner\/vms\/(\d+)\/mouse$/.exec(path);
    if (mouse && req.method === 'POST') {
      const seconds = Number(url.searchParams.get('seconds'));
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > 86_400) {
        error(res, 400, 'seconds invalido');
        return;
      }
      runner.startMouse(Number(mouse[1]), seconds);
      json(res, 200, { ok: true });
      return;
    }
    // Grava um arquivo dentro da VM, em ?path=.
    const file = /^\/runner\/vms\/(\d+)\/file$/.exec(path);
    if (file && req.method === 'POST') {
      const target = url.searchParams.get('path') ?? '';
      if (!target) throw new VmError('file sem path', 400);
      const data = await readBody(req, MAX_FILE);
      json(res, 200, await runner.agentWriteFile(Number(file[1]), target, data));
      return;
    }
    const stop = /^\/runner\/vms\/(\d+)\/capture\/stop$/.exec(path);
    if (stop && req.method === 'POST') {
      json(res, 200, { ok: true, vmid: Number(stop[1]) });
      return;
    }
    if (path === '/runner/vms' && req.method === 'GET') {
      json(res, 200, { vms: runner.list() });
      return;
    }
    if (path === '/runner/network' && req.method === 'GET') {
      json(res, 200, { modes: await runner.networkModes() });
      return;
    }
    if (path === '/runner/profiles' && req.method === 'GET') {
      json(res, 200, { profiles: await runner.profiles() });
      return;
    }
    error(res, 404, 'rota interna nao encontrada');
    return;
  }

  if (!path.startsWith('/api2/json')) {
    error(res, 404, 'rota nao encontrada');
    return;
  }

  // ---- login ----
  if (path === '/api2/json/access/ticket' && req.method === 'POST') {
    const body = await readBody(req);
    const form = parseForm(body);
    const username = single(form, 'username') ?? '';
    const password = single(form, 'password') ?? '';
    if (password !== config.password || !username.startsWith(config.user)) {
      error(res, 401, 'usuario ou senha do runner invalidos');
      return;
    }
    json(res, 200, { ticket: TICKET, CSRFPreventionToken: CSRF, username });
    return;
  }

  if (!authorized(req)) {
    error(res, 401, 'ticket do runner ausente ou invalido');
    return;
  }

  if (path === '/api2/json/version' && req.method === 'GET') {
    json(res, 200, { version: 'qemu-runner', release: '1.0' });
    return;
  }
  if (path === '/api2/json/cluster/nextid' && req.method === 'GET') {
    json(res, 200, runner.nextVmId());
    return;
  }

  const node = nodePath(path);
  if (!node) {
    error(res, 404, 'rota nao encontrada');
    return;
  }
  const rest = node.rest;

  if (rest === '/status' && req.method === 'GET') {
    json(res, 200, await runner.hostStats());
    return;
  }

  if (rest === '/qemu' && req.method === 'GET') {
    json(
      res,
      200,
      runner.list().map((vm) => ({
        vmid: vm.vmid,
        name: vm.name,
        status: vm.status,
        tags: vm.tags,
        template: vm.template ? 1 : undefined,
      })),
    );
    return;
  }

  const storage = /^\/storage\/[^/]+\/(status|content|upload)(?:\/(.+))?$/.exec(rest);
  if (storage) {
    if (storage[1] === 'status' && req.method === 'GET') {
      json(res, 200, { content: 'iso', active: 1 });
      return;
    }
    if (storage[1] === 'content' && req.method === 'GET') {
      json(res, 200, await runner.listIsos());
      return;
    }
    if (storage[1] === 'content' && storage[2] && req.method === 'DELETE') {
      await runner.deleteIso(decodeURIComponent(storage[2]));
      json(res, 200, null);
      return;
    }
    if (storage[1] === 'upload' && req.method === 'POST') {
      await handleUpload(req, res, runner);
      return;
    }
  }

  const task = /^\/tasks\/(.+)\/status$/.exec(rest);
  if (task && req.method === 'GET') {
    const upid = decodeURIComponent(task[1]);
    json(res, 200, runner.tasks.status(upid) ?? { status: 'stopped', exitstatus: 'OK' });
    return;
  }

  const vm = /^\/qemu\/(\d+)(\/.*)?$/.exec(rest);
  if (!vm) {
    error(res, 404, 'rota nao encontrada');
    return;
  }
  const vmid = Number(vm[1]);
  const action = vm[2] ?? '';

  if (action === '/clone' && req.method === 'POST') {
    const form = parseForm(await readBody(req));
    const newid = Number(single(form, 'newid') ?? 0);
    if (!newid) throw new VmError('clone sem newid', 400);
    const name = single(form, 'name') ?? `deeplook-${newid}`;
    const full = ['1', 'true'].includes(single(form, 'full') ?? '');
    const profile = single(form, 'profile') ?? '';
    json(res, 200, await runner.clone(newid, name, full, profile));
    return;
  }

  if (action === '/config' && req.method === 'GET') {
    json(res, 200, await runner.configGet(vmid));
    return;
  }
  if (action === '/config' && (req.method === 'PUT' || req.method === 'POST')) {
    const form = parseForm(await readBody(req));
    await runner.configPut(vmid, form);
    json(res, 200, null);
    return;
  }

  if (action === '/status/current' && req.method === 'GET') {
    json(res, 200, await runner.status(vmid));
    return;
  }
  if (action === '/status/start' && req.method === 'POST') {
    json(res, 200, await runner.start(vmid));
    return;
  }
  if (action === '/status/shutdown' && req.method === 'POST') {
    json(res, 200, await runner.stop(vmid, true));
    return;
  }
  if (action === '/status/stop' && req.method === 'POST') {
    json(res, 200, await runner.stop(vmid, false));
    return;
  }

  if (action === '/vncproxy' && req.method === 'POST') {
    const proxy = await runner.vncProxy(vmid);
    json(res, 200, { ...proxy, user: config.user, cert: null });
    return;
  }

  if (action === '/screenshot' && (req.method === 'POST' || req.method === 'GET')) {
    try {
      const png = await runner.screenshot(vmid);
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': png.length,
        'cache-control': 'no-store',
      });
      res.end(png);
    } catch (err) {
      // 501 faz a API cair para o print pelo console VNC (lib/sandbox-artifacts.ts).
      error(res, err instanceof VmError && err.status === 409 ? 409 : 501, reason(err));
    }
    return;
  }

  if (action === '/recording' && req.method === 'GET') {
    json(res, 200, runner.recording(vmid));
    return;
  }
  const frame = /^\/recording\/(\d+)$/.exec(action);
  if (frame && req.method === 'GET') {
    const png = await runner.recordingFrame(vmid, Number(frame[1]));
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length });
    res.end(png);
    return;
  }
  if (action === '/agent/get-osinfo' && (req.method === 'GET' || req.method === 'POST')) {
    json(res, 200, await runner.agentOsInfo(vmid));
    return;
  }
  if (action === '/agent/ping' && (req.method === 'GET' || req.method === 'POST')) {
    json(res, 200, await runner.agentPing(vmid));
    return;
  }
  if (action === '/agent/exec' && req.method === 'POST') {
    const form = parseForm(await readBody(req));
    const command = commandFrom(form);
    json(res, 200, await runner.agentExec(vmid, command));
    return;
  }
  if (action === '/agent/exec-status' && req.method === 'GET') {
    const pid = Number(url.searchParams.get('pid') ?? 0);
    if (!pid) throw new VmError('exec-status sem pid', 400);
    json(res, 200, await runner.agentStatus(vmid, pid));
    return;
  }

  if (action === '' && req.method === 'DELETE') {
    json(res, 200, await runner.destroy(vmid));
    return;
  }

  error(res, 404, `rota nao implementada: ${req.method} ${path}`);
}

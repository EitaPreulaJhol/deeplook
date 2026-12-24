import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

// Modos de rede do runner. O QEMU aqui e um programa falso: responde ao QMP e, se a linha de comando
// mandar, conecta no socket da rede. O gateway e o de verdade se NETGW_BIN aponta para ele (a CI
// compila o Go antes); sem isso, outro programa falso, que so abre o socket.

const dir = mkdtempSync(join(tmpdir(), 'dlrun-'));
const program = (name: string, source: string) => {
  const path = join(dir, name);
  writeFileSync(path, `#!${process.execPath}\n${source}`);
  chmodSync(path, 0o755);
  return path;
};

const FAKE_QEMU = `
const net = require('node:net');
const args = process.argv.slice(2);
require('node:fs').writeFileSync(process.env.DL_ARGS, JSON.stringify(args));
const unix = (re) => args.map((a) => re.exec(a)).find(Boolean)?.[1];
net.createServer((c) => {
  c.write(JSON.stringify({ QMP: {} }) + '\\r\\n');
  c.on('data', (d) => {
    for (const line of String(d).split('\\n').filter((l) => l.trim())) {
      const m = JSON.parse(line);
      const ret = m.execute === 'query-status' ? { running: true, status: 'running' } : {};
      c.write(JSON.stringify({ return: ret, id: m.id }) + '\\r\\n');
      if (m.execute === 'quit') process.exit(0);
    }
  });
}).listen(unix(/^unix:(.*qmp\\.sock)/));
const serial = args.map((a) => /path=(.*qga\\.sock)/.exec(a)).find(Boolean)?.[1];
if (serial) net.createServer((c) => {
  let left = '';
  c.on('data', (d) => {
    const lines = (left + d).split('\\n');
    left = lines.pop();
    for (const line of lines) {
      const m = JSON.parse(line);
      require('node:fs').appendFileSync(process.env.DL_ARGS + '.qga', line + '\\n');
      const b = Buffer.from(m.arguments?.['buf-b64'] ?? '', 'base64');
      c.write(JSON.stringify({ id: m.id, return: m.execute === 'guest-file-open' ? 7 : { count: b.length } }) + '\\n');
    }
  });
}).listen(serial);
const wire = unix(/addr\\.path=(.*net\\.sock)/);
if (wire) net.connect(wire).on('error', () => process.exit(3));
setInterval(() => {}, 1000);
`;
const FAKE_IMG = `
const a = process.argv.slice(2);
if (a[0] === 'info') console.log('{"format":"qcow2"}');
else require('node:fs').writeFileSync(a.at(-1), 'disco');
`;
const FAKE_GATEWAY = `
const o = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split(/=(.*)/s)));
const fs = require('node:fs');
fs.writeFileSync(o.dir + '/ca.pem', '-----BEGIN CERTIFICATE-----');
fs.writeFileSync(o.dir + '/events.jsonl', '');
require('node:net').createServer((c) => c.on('close', () => process.exit(0))).listen(o.socket);
`;

const proxy = http.createServer((req, res) =>
  res.writeHead(req.url === '/health' ? 200 : 400).end(),
);
type Runner = import('../src/qemu').QemuRunner;
let runner: Runner;
let base = '';
let server: http.Server;
let config: typeof import('../src/config').config;

before(async () => {
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  mkdirSync(join(dir, 'templates'));
  writeFileSync(join(dir, 'templates', 'windows.qcow2'), 'disco');
  Object.assign(process.env, {
    QEMU_RUNNER_PASSWORD: 'senha-do-teste',
    QEMU_DATA_DIR: dir,
    QEMU_UEFI: 'false',
    QEMU_BIN: program('qemu', FAKE_QEMU),
    QEMU_IMG: program('qemu-img', FAKE_IMG),
    QEMU_NETGW_BIN: process.env.NETGW_BIN ?? program('netgw', FAKE_GATEWAY),
    DL_ARGS: join(dir, 'args.json'),
  });
  ({ config } = await import('../src/config'));
  const { QemuRunner } = await import('../src/qemu');
  const { createServer } = await import('../src/server');
  runner = new QemuRunner();
  server = await createServer(runner);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  for (const vm of runner.list()) await runner.destroy(vm.vmid);
  server.close();
  server.closeAllConnections();
  proxy.close();
});

const get = (path: string, token = 'senha-do-teste') =>
  fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
const args = () => (JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8')) as string[]).join(' ');

test('modos: a internet real só com o proxy no ar', async () => {
  const modes = async () =>
    ((await (await get('/runner/network')).json()) as { data: { modes: string[] } }).data.modes;
  assert.deepEqual(await modes(), ['isolated', 'fake']);
  config.egressProxy = 'http://127.0.0.1:1';
  assert.deepEqual(await modes(), ['isolated', 'fake']);
  config.egressProxy = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
  assert.deepEqual(await modes(), ['isolated', 'fake', 'internet']);
  const { netgwBin } = config;
  config.netgwBin = '/nao/existe';
  assert.deepEqual(await modes(), ['isolated']);
  config.netgwBin = netgwBin;
});

test('isolada: a rede do próprio QEMU, sem saída', async () => {
  await runner.clone(2001, 'vm');
  await runner.start(2001);
  assert.match(args(), /-netdev user,id=net0,restrict=on /);
  assert.equal((await get('/runner/vms/2001/network/events')).status, 404);
  await runner.destroy(2001);
});

test('simulada: o gateway sobe antes, os registros saem pela API e tudo cai com a VM', async () => {
  await runner.clone(2002, 'vm');
  await runner.configPut(2002, { network: 'fake', tls_inspect: '1' });
  await runner.start(2002);
  assert.match(
    args(),
    /-netdev stream,id=net0,server=off,addr\.type=unix,addr\.path=\S+net\.sock /,
  );
  const net = join(dir, 'vms', '2002', 'net');
  assert.match(await (await get('/runner/vms/2002/network/ca')).text(), /BEGIN CERTIFICATE/);
  writeFileSync(join(net, 'events.jsonl'), 'linha 1\nlinha 2\n');
  assert.equal(await (await get('/runner/vms/2002/network/events?offset=8')).text(), 'linha 2\n');
  assert.equal(await (await get('/runner/vms/2002/network/events?offset=999')).text(), '');
  assert.equal((await get('/runner/vms/2002/network/events', 'outro')).status, 401);
  assert.equal((await get('/runner/vms/2002/network/state')).status, 404);
  assert.equal((await get(`/runner/vms/2002/network/${'a'.repeat(64)}`)).status, 404);
  await runner.destroy(2002);
  assert.equal(existsSync(net), false);
});

test('perfis: o sistema de cada template, e o disco de cada um', async () => {
  for (const [id, disk, meta] of [
    ['linux-ubuntu', 'disk.qcow2', '{"os":"linux","memoryMb":2048}'],
    ['dell', 'windows.qcow2', '{}'],
    ['incompleto', 'outro.txt', '{}'],
  ]) {
    mkdirSync(join(dir, 'templates', id));
    writeFileSync(join(dir, 'templates', id, disk), 'disco');
    writeFileSync(join(dir, 'templates', id, 'profile.json'), meta);
    if (id === 'dell') writeFileSync(join(dir, 'templates', id, 'OVMF_VARS.fd'), 'vars');
  }
  assert.deepEqual(await runner.profiles(), [
    { id: 'dell', active: false, os: 'windows' },
    { id: 'linux-ubuntu', active: false, os: 'linux' },
  ]);
  await runner.clone(2004, 'vm', false, 'linux-ubuntu');
  await runner.start(2004);
  // O relogio de um Linux e em UTC; o do Windows, na hora local.
  assert.match(args(), /-rtc base=utc,/);
  assert.match(args(), /-m 2048 /);
  await runner.destroy(2004);
});

test('arquivo para a VM: em partes, pelo agente, e só com a senha do runner', async () => {
  await runner.clone(2005, 'vm', false, 'linux-ubuntu');
  const send = (path: string, token = 'senha-do-teste') =>
    fetch(`${base}/runner/vms/2005/file${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: Buffer.alloc(200_000, 'a'),
    });
  assert.equal((await send('?path=/tmp/x')).status, 409);
  await runner.start(2005);
  assert.equal((await send('?path=/tmp/x', 'outra')).status, 401);
  assert.equal((await send('')).status, 400);
  const res = await send(`?path=${encodeURIComponent('C:\\Users\\Public\\Desktop\\á b.txt')}`);
  assert.deepEqual(await res.json(), { data: { size: 200_000 } });
  const calls = readFileSync(join(dir, 'args.json.qga'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { execute: string; arguments: Record<string, string> });
  assert.deepEqual(
    calls.map((c) => c.execute),
    ['guest-file-open', 'guest-file-write', 'guest-file-write', 'guest-file-close'],
  );
  assert.equal(calls[0].arguments.path, 'C:\\Users\\Public\\Desktop\\á b.txt');
  await runner.destroy(2005);
});

test('modo desconhecido é recusado, e sem o gateway a VM não liga', async () => {
  await runner.clone(2003, 'vm');
  await assert.rejects(runner.configPut(2003, { network: 'ponte' }), /modo de rede indisponivel/);
  await runner.configPut(2003, { network: 'fake' });
  const { netgwBin } = config;
  config.netgwBin = '/bin/false';
  await assert.rejects(runner.start(2003), /a rede da VM 2003 nao subiu/);
  assert.equal(runner.get(2003).status, 'stopped');
  config.netgwBin = netgwBin;
  await runner.destroy(2003);
});

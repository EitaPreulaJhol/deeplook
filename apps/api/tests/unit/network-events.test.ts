import assert from 'node:assert/strict';
import { test } from 'node:test';

import { networkBehaviors } from '../../src/lib/behavior';
import {
  describeBody,
  eventOwners,
  type NetworkEvent,
  parseNetworkEvents,
} from '../../src/lib/network-events';
import { installCaCommand } from '../../src/lib/sandbox-network';
import { suricataIndicators } from '../../src/lib/suricata';

// Conversas de rede registradas pelo gateway (lib/network-events.ts).

const line = (e: object) => `${JSON.stringify({ time: '2026-12-24T01:02:03.000Z', ...e })}\n`;
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');

test('lê só as linhas inteiras; a cortada fica para a próxima vez', () => {
  const whole =
    line({ seq: 1, kind: 'dns', host: 'a\u0000b.example', qtype: 'A', answers: ['198.18.0.10'] }) +
    'lixo\n' +
    line({ seq: 2, kind: 'novo-tipo' }) +
    line({ seq: 3, kind: 'http', url: 'http://x/', request: { size: 2, preview: b64('oi') } });
  const { events, bytes } = parseNetworkEvents(Buffer.from(`${whole}{"seq":4,"ki`));
  assert.equal(bytes, Buffer.byteLength(whole));
  assert.deepEqual(
    events.map((e) => e.seq),
    [1, 3],
  );
  assert.equal(events[0].host, 'ab.example');
  assert.deepEqual(events[0].data.answers, ['198.18.0.10']);
  assert.equal(events[1].data.request?.text, 'oi');
  assert.deepEqual(parseNetworkEvents(Buffer.from('{"seq":')), { events: [], bytes: 0 });
});

test('corpo: texto, binário em hexadecimal, e corte no meio de um caractere', () => {
  assert.equal(describeBody({ size: 9, preview: b64('usuário=1') }).text, 'usuário=1');
  assert.equal(
    describeBody({ size: 4, preview: b64(Buffer.from('4d5a0090', 'hex')) }).hex,
    '4d5a0090',
  );
  const cut = Buffer.from('ação'.repeat(50)).subarray(0, -2);
  assert.ok(describeBody({ size: 400, preview: b64(cut) }).text?.startsWith('ação'));
  assert.deepEqual(describeBody({ size: 0 }), { size: 0, sha256: undefined, saved: undefined });
});

const event = (kind: string, e: Partial<NetworkEvent> & { data: NetworkEvent['data'] }) =>
  ({
    seq: 1,
    time: new Date('2026-12-24T01:02:03Z'),
    kind,
    proto: 'tcp',
    dst: '198.18.0.10',
    dstPort: 443,
    host: 'c2.example',
    tls: true,
    simulated: true,
    ...e,
  }) satisfies NetworkEvent;

test('comportamentos pela rede: o que o Windows faz não conta', () => {
  const sample = [{ image: 'fatura.exe', sample: true }];
  const windows = [{ image: 'svchost.exe', sample: false }];
  const post = event('http', { data: { method: 'POST', url: 'https://c2.example/gate' } });
  const ids = (e: NetworkEvent, by: typeof sample | null) =>
    networkBehaviors([e], {
      endpoints: by ? { '198.18.0.10:443': by } : {},
      names: {},
    }).map((b) => b.id);
  assert.deepEqual(ids(post, sample), ['postsData']);
  assert.deepEqual(ids(post, windows), []);
  // Sem dono conhecido, um POST pode ser do Windows; um e-mail ou o Telegram, nao.
  assert.deepEqual(ids(post, null), []);
  const telegram = { method: 'POST', url: 'https://api.telegram.org/bot1:A/sendDocument' };
  assert.deepEqual(ids(event('http', { data: telegram }), null), ['webhookExfil']);
  assert.deepEqual(ids(event('mail', { data: { user: 'a@b.c', password: 'x' } }), null), [
    'mailExfil',
  ]);
  assert.deepEqual(ids(event('ftp', { data: { method: 'STOR', path: '/a.zip' } }), null), [
    'ftpUpload',
  ]);
  assert.deepEqual(ids(event('ftp', { data: { method: 'LOGIN' } }), null), []);
  const get = (url: string) => event('http', { data: { method: 'GET', url } });
  assert.deepEqual(ids(get('http://c2.example/a.exe?x=1'), sample), ['fetchesCode']);
  assert.deepEqual(ids(get('http://c2.example/index.html'), sample), []);
  assert.deepEqual(ids(event('raw', { data: { request: { size: 9 } } }), sample), ['rawChannel']);
});

test('o dono: pelo destino, ou por quem consultou o nome', () => {
  const by = [{ image: 'a.exe', sample: true }];
  const owners = { endpoints: {}, names: { 'c2.example': by } };
  assert.deepEqual(eventOwners(event('http', { data: {} }), owners), by);
  assert.deepEqual(eventOwners(event('http', { host: 'outro', data: {} }), owners), []);
});

test('o endereço da internet simulada não vira indicador', () => {
  const alert = { sid: 1, signature: 'x', count: 1, src: '192.168.1.104:5000' };
  const found = suricataIndicators({
    alerts: [
      { ...alert, dst: '198.18.0.10:443' },
      { ...alert, dst: '45.1.2.3:443' },
    ],
    dns: [],
    http: [],
    tls: [],
    alertsTotal: 2,
    version: null,
    rules: null,
  });
  assert.deepEqual(found, ['45.1.2.3']);
});

test('a CA entra pelo .NET, sem arquivo na VM', () => {
  const script = Buffer.from(installCaCommand('QUJD').at(-1)!, 'base64').toString('utf16le');
  assert.match(script, /FromBase64String\('QUJD'\)/);
  assert.match(script, /X509Store\('Root', 'LocalMachine'\)/);
  assert.doesNotMatch(script, /Set-Content|Out-File|WriteAll/);
});

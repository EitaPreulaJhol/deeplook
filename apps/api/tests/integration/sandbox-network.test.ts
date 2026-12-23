// Modulo (os outros testes de integracao tambem declaram fails/ok no topo).
export {};

let fails = 0;
const ok = (label: string, cond: boolean | undefined, detail: unknown = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FALHA'} ${label}${cond ? '' : ' ' + JSON.stringify(detail)}`);
};

// Modos de rede do sandbox: a escolha ao abrir, o que chega ao runner, a CA instalada na VM antes da
// amostra, os registros do gateway lidos aos poucos, o download que vira amostra filha, as chaves do
// TLS guardadas no fim e quem pode ver.
async function main() {
  process.env.SANDBOX_ENABLED = 'true';
  process.env.SANDBOX_MOCK = 'true';
  process.env.SANDBOX_TEMPLATE_VMID = '100';
  const { createHash } = await import('node:crypto');
  // A ISO da amostra vem do genisoimage da imagem da API, que a maquina do teste pode nao ter: aqui
  // so importa que saia um arquivo.
  const { chmodSync, mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const bin = mkdtempSync(join(tmpdir(), 'deeplook-iso-bin-'));
  writeFileSync(
    join(bin, 'genisoimage'),
    '#!/bin/sh\nwhile [ "$1" != "-o" ]; do shift; done\necho iso > "$2"\n',
  );
  chmodSync(join(bin, 'genisoimage'), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  const { PutObjectCommand } = await import('@aws-sdk/client-s3');
  const { env } = await import('../../src/env');
  const { hashPassword } = await import('../../src/lib/crypto');
  const { prisma } = await import('../../src/lib/prisma');
  const { ensureBucket, s3 } = await import('../../src/lib/s3');
  const { control } = await import('../../src/lib/sandbox-control');
  const { mockNetwork, mockReset } = await import('../../src/lib/sandbox-mock');
  const { autoRunTick, autoRunTiming } = await import('../../src/lib/sandbox-autorun');
  const { dispose, initSandbox } = await import('../../src/lib/sandbox');
  const { networkTick } = await import('../../src/lib/sandbox-network');
  const { sysmonRow } = await import('../../src/lib/sysmon');
  await ensureBucket(3, 500);
  mockReset();
  autoRunTiming.sysmonWaitMs = 0;
  const { buildApp } = await import('../../src/app');
  const app = await buildApp();
  await app.ready();
  const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
  await initSandbox(quiet);

  const passwordHash = await hashPassword('senha-123!');
  const mk = (email: string, role: 'USER' | 'ANALYST') =>
    prisma.user.create({ data: { email, displayName: email, role, passwordHash } });
  const ana = await mk('ana@x.io', 'ANALYST');
  await mk('u@x.io', 'USER');
  const login = async (email: string) =>
    String(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { email, password: 'senha-123!' },
        })
      ).headers['set-cookie'],
    ).split(';')[0];
  const [cAna, cUser] = [await login('ana@x.io'), await login('u@x.io')];
  const get = (url: string, cookie = cAna, headers = {}) =>
    app.inject({ method: 'GET', url, headers: { cookie, ...headers } });

  await s3.send(
    new PutObjectCommand({ Bucket: env.S3_BUCKET, Key: 'samples/net', Body: Buffer.from('MZ') }),
  );
  let n = 0;
  const entryOf = () =>
    prisma.entry.create({
      data: {
        type: 'FILE',
        title: 'fatura.exe',
        originalFilename: 'fatura.exe',
        storageKey: 'samples/net',
        bucket: env.S3_BUCKET,
        sha256: String(++n).repeat(64).slice(0, 64),
        ownerId: ana.id,
      },
    });
  const open = (entryId: string, payload: object) =>
    app.inject({
      method: 'POST',
      url: `/api/entries/${entryId}/sandbox`,
      headers: { cookie: cAna },
      payload,
    });
  const running = async (id: string) => {
    for (let i = 0; i < 200; i++) {
      const s = await prisma.sandboxSession.findUniqueOrThrow({ where: { id } });
      if (s.status === 'FAILED') throw new Error(`o ambiente falhou: ${s.lastError}`);
      if (s.status === 'RUNNING') return s;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('o ambiente não subiu');
  };

  // ---- 1. Os modos oferecidos e a recusa do que o runner nao tem.
  const entry = await entryOf();
  const info = (await get(`/api/entries/${entry.id}/sandbox`)).json();
  ok(
    'modos do runner, com a internet simulada de partida',
    info.network.modes.join() === 'isolated,fake' && info.network.default === 'fake',
    info.network,
  );
  const refused = await open(entry.id, { network: 'internet' });
  ok('internet real desligada: recusada', refused.statusCode === 409, refused.json());
  ok('modo inválido: recusado', (await open(entry.id, { network: 'ponte' })).statusCode === 400);

  // ---- 2. Sem escolha: simulada, e o runner recebe o modo.
  const opened = (await open(entry.id, { autoRun: true })).json().session;
  const s = await running(opened.id);
  const config = await control<Record<string, unknown>>(`/nodes/qemu/qemu/${s.vmid}/config`);
  ok(
    'o runner recebe o modo e o TLS aberto',
    s.network === 'fake' && s.tlsInspect && config.network === 'fake' && config.tls_inspect === 1,
    { s, config },
  );

  // ---- 3. A CA entra antes da amostra.
  const der = Buffer.from('certificado'.repeat(30)).toString('base64');
  mockNetwork.files.set(
    'ca',
    Buffer.from(`-----BEGIN CERTIFICATE-----\n${der}\n-----END CERTIFICATE-----\n`),
  );
  for (let i = 0; i < 3; i++) await autoRunTick();
  const ran = await prisma.sandboxSession.findUniqueOrThrow({ where: { id: s.id } });
  ok(
    'CA instalada uma vez, antes da execução',
    ran.autoRun === 'DONE' &&
      mockNetwork.roots.join() === der &&
      ran.tlsCaError === null &&
      ran.tlsCaAt! <= ran.autoRunAt!,
    { ran, roots: mockNetwork.roots.length },
  );

  // ---- 4. Registros lidos aos poucos.
  const payload = Buffer.from('MZ segundo estagio');
  const sha256 = createHash('sha256').update(payload).digest('hex');
  mockNetwork.files.set(sha256, payload);
  const line = (seq: number, kind: string, extra: object) =>
    `${JSON.stringify({ seq, kind, time: new Date(Date.UTC(2026, 11, 24, 1, 0, seq)).toISOString(), proto: 'tcp', dst: '198.18.0.11', dstPort: 443, host: 'c2.example', simulated: true, tls: true, ...extra })}\n`;
  const b64 = (t: string) => Buffer.from(t).toString('base64');
  const part1 =
    line(1, 'dns', { host: 'c2.example', qtype: 'A', answers: ['198.18.0.11'], dstPort: 53 }) +
    line(2, 'http', {
      method: 'POST',
      url: 'https://c2.example/gate',
      status: 200,
      request: { size: 9, preview: b64('id=PC-01\u0000') },
    });
  const part2 =
    line(3, 'http', {
      method: 'GET',
      url: 'https://c2.example/a/stage2.exe?k=1',
      status: 200,
      response: { size: payload.length, sha256, saved: true, preview: b64('MZ segundo') },
    }) + line(4, 'blocked', { dst: '10.0.0.5', dstPort: 445, error: 'rede interna' });
  const process1: { id: number; data: Record<string, string> }[] = [
    {
      id: 1,
      data: {
        ProcessGuid: '{b}',
        Image: 'C:\\Users\\a\\Downloads\\fatura.exe',
        CommandLine: 'fatura.exe',
      },
    },
    {
      id: 3,
      data: {
        ProcessGuid: '{b}',
        Image: 'C:\\Users\\a\\Downloads\\fatura.exe',
        DestinationIp: '198.18.0.11',
        DestinationPort: '443',
      },
    },
  ];
  await prisma.sandboxSysmonEvent.createMany({
    data: process1.map((e, i) => ({
      sessionId: s.id,
      ...sysmonRow({ ...e, rec: 5000 + i, time: '2026-12-24T01:00:00.000Z' }),
    })),
  });
  mockNetwork.files.set('events', Buffer.from(part1 + part2.slice(0, 40)));
  const first = (await get(`/api/sandbox/${s.id}/network`)).json();
  ok(
    'primeira leitura: só as linhas inteiras',
    first.events.length === 2 && first.mode === 'fake' && first.counts.http === 1,
    first,
  );
  mockNetwork.files.set('events', Buffer.from(part1 + part2));
  const all = (await get(`/api/sandbox/${s.id}/network`, cAna, { 'accept-language': 'en' })).json();
  ok(
    'segunda: o resto, sem repetir; motivo no idioma de quem pede',
    all.events.map((e: { seq: number }) => e.seq).join() === '1,2,3,4' &&
      all.events[3].error === 'internal network',
    all,
  );
  ok(
    'o processo da amostra em cada conversa',
    all.events[1].by[0]?.image === 'fatura.exe' && all.events[1].by[0]?.sample === true,
    all.events[1],
  );
  const onlyHttp = (await get(`/api/sandbox/${s.id}/network?kinds=http`)).json();
  ok('filtro por tipo', onlyHttp.events.length === 2 && onlyHttp.counts.dns === 1, onlyHttp);

  // ---- 5. O download vira amostra filha.
  const dropped = (await get(`/api/sandbox/${s.id}/dropped`)).json().files;
  const child = await prisma.entry.findUnique({
    where: { id: dropped[0]?.childEntryId ?? '' },
    select: { parentEntryId: true, originalFilename: true, sha256: true },
  });
  ok(
    'arquivo baixado: amostra filha, com o endereço de origem',
    dropped.length === 1 &&
      dropped[0].path === 'https://c2.example/a/stage2.exe?k=1' &&
      child?.parentEntryId === entry.id &&
      child.originalFilename === 'stage2.exe' &&
      child.sha256 === sha256,
    { dropped, child },
  );

  // ---- 6. Comportamento e resumo.
  const behavior = (await get(`/api/sandbox/${s.id}/behavior`)).json();
  const ids = behavior.behaviors.map((b: { id: string }) => b.id);
  ok(
    'comportamentos pela rede, e a conexão simulada conta',
    ['fetchesCode', 'postsData', 'contactsInternet'].every((id) => ids.includes(id)),
    ids,
  );
  const summary = (await get(`/api/sandbox/${s.id}/summary`)).json();
  ok(
    'resumo com o modo e os pedidos',
    summary.session.network === 'fake' &&
      summary.requests.includes('POST https://c2.example/gate') &&
      summary.requests.length === 2,
    summary.requests,
  );

  // ---- 7. Permissoes, chaves no fim e encerramento.
  const { statusCode: early } = await get(`/api/sandbox/${s.id}/network/keys`);
  ok('chaves só depois do fim', early === 404);
  mockNetwork.files.set('keys', Buffer.from('CLIENT_RANDOM aa bb\n'));
  await dispose(s.id);
  const keys = await get(`/api/sandbox/${s.id}/network/keys`);
  ok('chaves do TLS guardadas', keys.body === 'CLIENT_RANDOM aa bb\n', keys.body);
  ok(
    'download das chaves na auditoria',
    (await prisma.auditEvent.count({ where: { detail: { contains: 'chaves TLS' } } })) === 1,
  );
  ok(
    'usuário comum não vê',
    (await get(`/api/sandbox/${s.id}/network`, cUser)).statusCode === 403 &&
      (await get(`/api/sandbox/${s.id}/network/keys`, cUser)).statusCode === 403,
  );

  // ---- 8. Sem execucao automatica: a CA entra quando o agente responde. Falhando, o motivo fica.
  mockNetwork.modes = ['isolated', 'fake', 'internet'];
  mockNetwork.files.delete('ca');
  const e2 = await entryOf();
  const s2 = await running((await open(e2.id, { network: 'internet' })).json().session.id);
  await networkTick();
  const failed = await prisma.sandboxSession.findUniqueOrThrow({ where: { id: s2.id } });
  ok(
    'internet real: TLS aberto por padrão, e a falha da CA com o motivo',
    failed.network === 'internet' &&
      failed.tlsInspect &&
      failed.tlsCaError === 'o runner não entregou a CA da rede',
    failed,
  );
  const history = await prisma.entryEvent.findFirst({
    where: { entryId: e2.id, type: 'SANDBOX_OPENED' },
  });
  ok('internet real no histórico da amostra', history?.detail === 'internet real', history);
  await dispose(s2.id);
  const e3 = await entryOf();
  const s3b = await running(
    (await open(e3.id, { network: 'internet', tlsInspect: false })).json().session.id,
  );
  await networkTick();
  const closed = await prisma.sandboxSession.findUniqueOrThrow({ where: { id: s3b.id } });
  ok('TLS fechado: sem CA na VM', !closed.tlsInspect && closed.tlsCaAt === null, closed);
  await dispose(s3b.id);
  const e4 = await entryOf();
  const s4 = await running((await open(e4.id, { network: 'isolated' })).json().session.id);
  const c4 = await control<Record<string, unknown>>(`/nodes/qemu/qemu/${s4.vmid}/config`);
  ok('isolada: o runner nem recebe o modo', !('network' in c4) && !s4.tlsInspect, c4);
  await dispose(s4.id);

  await app.close();
  console.log(fails ? `${fails} falha(s)` : 'Tudo certo');
  process.exit(fails ? 1 : 0);
}
main().catch((err) => {
  console.error(err);
  process.exit(1);
});

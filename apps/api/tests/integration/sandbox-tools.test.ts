// Modulo (os outros testes de integracao tambem declaram fails/ok no topo).
export {};

let fails = 0;
const ok = (label: string, cond: boolean | undefined, detail: unknown = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FALHA'} ${label}${cond ? '' : ' ' + JSON.stringify(detail)}`);
};

// O que as sandboxes comerciais tem alem da execucao, com o runner simulado: link aberto no navegador
// da VM, pais da vitima, arquivo mandado para o ambiente no ar, gravacao da tela e o relatorio em JSON.
async function main() {
  process.env.SANDBOX_ENABLED = 'true';
  process.env.SANDBOX_MOCK = 'true';
  process.env.SANDBOX_TEMPLATE_VMID = '100';
  const { chmodSync, existsSync, mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const bin = mkdtempSync(join(tmpdir(), 'deeplook-iso-bin-'));
  // genisoimage falso: anota o que iria no CD.
  writeFileSync(
    join(bin, 'genisoimage'),
    `#!/bin/sh\nfor last; do :; done\nls "$last" > ${bin}/cd.txt\nwhile [ "$1" != "-o" ]; do shift; done\necho iso > "$2"\n`,
  );
  chmodSync(join(bin, 'genisoimage'), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;

  const { hashToken, newTokenSecret } = await import('../../src/lib/api-tokens');
  const { hashPassword } = await import('../../src/lib/crypto');
  const { prisma } = await import('../../src/lib/prisma');
  const { ensureBucket } = await import('../../src/lib/s3');
  const { mockAutoRuns, mockNetwork, mockReset } = await import('../../src/lib/sandbox-mock');
  const { autoRunTick, autoRunTiming } = await import('../../src/lib/sandbox-autorun');
  const { dispose, initSandbox } = await import('../../src/lib/sandbox');
  await ensureBucket(3, 500);
  mockReset();
  autoRunTiming.sysmonWaitMs = 0;
  const { buildApp } = await import('../../src/app');
  const app = await buildApp();
  await app.ready();
  const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
  await initSandbox(quiet);

  const passwordHash = await hashPassword('senha-123!');
  await prisma.user.create({
    data: { email: 'ana@x.io', displayName: 'ana', role: 'ANALYST', passwordHash },
  });
  await prisma.user.create({
    data: { email: 'u@x.io', displayName: 'u', role: 'USER', passwordHash },
  });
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
  const call = (method: 'GET' | 'POST', url: string, payload?: object, cookie = cAna) =>
    app.inject({ method, url, headers: { cookie }, payload });
  const upload = async (name: string, data: Buffer): Promise<string> => {
    const mark = 'limite-do-teste';
    const res = await app.inject({
      method: 'POST',
      url: '/api/entries/file',
      headers: { cookie: cAna, 'content-type': `multipart/form-data; boundary=${mark}` },
      payload: Buffer.concat([
        Buffer.from(
          `--${mark}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
        ),
        data,
        Buffer.from(`\r\n--${mark}--\r\n`),
      ]),
    });
    return (res.json() as { entry: { id: string } }).entry.id;
  };
  const session = (id: string) => prisma.sandboxSession.findUniqueOrThrow({ where: { id } });
  const running = async (id: string) => {
    for (let i = 0; i < 200; i++) {
      const s = await session(id);
      if (s.status === 'FAILED') throw new Error(`o ambiente falhou: ${s.lastError}`);
      if (s.status === 'RUNNING') return s;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('o ambiente não subiu');
  };

  const launcher = () =>
    Buffer.from(
      /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(mockAutoRuns.at(-1)?.script ?? '')?.[1] ?? '',
      'base64',
    ).toString('utf16le');

  // ---- 1. Um link: sem CD, sempre sozinho, no navegador e no pais pedidos.
  const link = (
    await call('POST', '/api/entries/url', {
      url: 'https://banco.example/login?a="x"',
      title: 'link',
    })
  ).json().entry.id;
  const info = (await call('GET', `/api/entries/${link}/sandbox`)).json();
  ok('o diálogo sabe que é um link', info.link === true && info.sampleOs === 'windows', info);
  const s1 = await running(
    (
      await call('POST', `/api/entries/${link}/sandbox`, {
        browser: 'chrome',
        locale: 'pt-BR',
        memoryDump: true,
      })
    ).json().session.id,
  );
  ok(
    'link: execução automática, sem CD nem dump',
    s1.autoRun === 'PENDING' &&
      s1.isoVolume === null &&
      !s1.memoryDump &&
      !existsSync(join(bin, 'cd.txt')),
    s1,
  );
  for (let i = 0; i < 3; i++) await autoRunTick();
  const script = launcher();
  ok(
    'link: no navegador pedido, com o endereço sem aspas, e o país antes',
    script.includes("'chrome.exe'") &&
      script.includes(Buffer.from('https://banco.example/login?a=%22x%22').toString('base64')) &&
      script.indexOf("Set-Culture 'pt-BR'") > 0 &&
      (mockAutoRuns.at(-1)?.script ?? '').includes('E. South America Standard Time'),
    script,
  );

  // ---- 2. Arquivo mandado para a VM no ar.
  const send = (id: string, name: string, cookie = cAna) =>
    app.inject({
      method: 'POST',
      url: `/api/sandbox/${id}/files`,
      headers: { cookie, 'content-type': 'multipart/form-data; boundary=lim' },
      payload: `--lim\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\n\r\nsenha 1234\r\n--lim--\r\n`,
    });
  const sent = await send(s1.id, '..\\..\\se;nha.txt');
  ok(
    'arquivo na área de trabalho, com nome seguro',
    sent.statusCode === 201 &&
      /^C:\\Users\\Public\\Desktop\\[\w. -]+\.txt$/.test(mockNetwork.sent[0]?.path ?? '') &&
      mockNetwork.sent[0].data.toString() === 'senha 1234',
    [sent.json(), mockNetwork.sent],
  );
  const history = await prisma.entryEvent.findFirst({
    where: { entryId: link, type: 'SANDBOX_FILE_SENT' },
  });
  ok('envio no histórico, com o SHA-256', /[0-9a-f]{64}$/.test(history?.detail ?? ''));
  ok('outra pessoa não manda', (await send(s1.id, 'a.txt', cUser)).statusCode === 403);

  // ---- 3. A gravacao, guardada antes de a VM sumir.
  mockNetwork.frames.push(Date.now() - 5000, Date.now() - 1000);
  await dispose(s1.id);
  const frames = (await call('GET', `/api/sandbox/${s1.id}/recording`)).json().frames;
  const frame = await call('GET', `/api/sandbox/${s1.id}/recording/1`);
  ok(
    'gravação: os quadros na ordem, cada um inteiro',
    frames.length === 2 &&
      frames[0].time < frames[1].time &&
      frame.headers['content-type'] === 'image/png' &&
      frame.rawPayload.subarray(1, 4).toString() === 'PNG',
    frames,
  );
  ok(
    'quadro que não existe',
    (await call('GET', `/api/sandbox/${s1.id}/recording/9`)).statusCode === 404,
  );
  ok('arquivo só com o ambiente no ar', (await send(s1.id, 'a.txt')).statusCode === 409);

  // ---- 4. O relatorio em JSON, tambem por token de API.
  const exe = await upload('fatura.exe', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(300, 7)]));
  const secret = newTokenSecret();
  const ana = await prisma.user.update({
    where: { email: 'ana@x.io' },
    data: { apiAccess: true },
  });
  await prisma.apiToken.create({
    data: {
      userId: ana.id,
      name: 'soar',
      prefix: secret.slice(0, 12),
      tokenHash: hashToken(secret),
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
  const bearer = { authorization: `Bearer ${secret}` };
  const byToken = (method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url, headers: bearer, payload });
  const opened = await byToken('POST', `/api/entries/${exe}/sandbox`, { autoRun: true });
  ok('token abre o ambiente', opened.statusCode === 201, opened.json());
  const s2 = await running(opened.json().session.id);
  for (let i = 0; i < 3; i++) await autoRunTick();
  const report = await byToken('GET', `/api/sandbox/${s2.id}/report`);
  const r = report.json();
  ok(
    'relatório completo por token',
    report.statusCode === 200 &&
      r.sample.id === exe &&
      /^[0-9a-f]{64}$/.test(r.sample.sha256) &&
      r.environment.os === 'windows' &&
      [
        'behaviors',
        'attack',
        'sigma',
        'processes',
        'network',
        'apiCalls',
        'scripts',
        'mutexes',
        'droppedFiles',
      ].every((k) => Array.isArray(r[k])),
    r,
  );
  ok(
    'usuário comum não lê',
    (await call('GET', `/api/sandbox/${s2.id}/report`, undefined, cUser)).statusCode === 403,
  );

  await app.close();
  console.log(fails ? `${fails} falha(s)` : 'Tudo certo');
  process.exit(fails ? 1 : 0);
}
main().catch((err) => {
  console.error(err);
  process.exit(1);
});

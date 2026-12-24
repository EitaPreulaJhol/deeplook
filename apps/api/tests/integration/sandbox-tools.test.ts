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
  const { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } =
    await import('node:fs');
  const { gzipSync } = await import('node:zlib');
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
  const { mockAutoRuns, mockGuest, mockNetwork, mockReset } =
    await import('../../src/lib/sandbox-mock');
  const { collectArtifacts } = await import('../../src/lib/sandbox-artifacts');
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
    'relatório: nota, malware, eventos com a hora e o processo, e onde baixar o resto',
    typeof r.verdict?.score === 'number' &&
      Array.isArray(r.malware.families) &&
      Array.isArray(r.memoryDumps) &&
      r.downloads.timeline === `/api/sandbox/${s2.id}/timeline/export?format=json` &&
      r.eventsTotal === r.events.length &&
      r.events.every(
        (e: { time: string; kind: string; detail: object }) => e.time && e.kind && e.detail,
      ),
    { verdict: r.verdict, events: r.events?.slice(0, 2), downloads: r.downloads },
  );
  ok(
    'usuário comum não lê',
    (await call('GET', `/api/sandbox/${s2.id}/report`, undefined, cUser)).statusCode === 403,
  );

  // ---- 5. Android: o APK vai para o template dele; coletor, CA, execucao, leitura e pacote.
  const stub = join(process.cwd(), 'androidmon', 'bin');
  const made = ['mon', 'hooks.js'].filter((f) => !existsSync(join(stub, f)));
  mkdirSync(stub, { recursive: true });
  for (const f of made) writeFileSync(join(stub, f), 'x');
  const apk = await upload(
    'banco.apk',
    Buffer.from(`PK\x03\x04${'\0'.repeat(26)}AndroidManifest.xml${'\0'.repeat(80)}`, 'latin1'),
  );
  ok(
    'sem template Android: recusada, com o motivo',
    /template Android/.test((await call('POST', `/api/entries/${apk}/sandbox`)).json().error),
  );
  mockNetwork.profiles = [{ id: 'android', active: false, os: 'android' }];
  mockNetwork.sent.length = 0;
  const s3 = await running(
    (await call('POST', `/api/entries/${apk}/sandbox`, { autoRun: true, interact: true })).json()
      .session.id,
  );
  ok(
    'template Android, com os ganchos e o usuário simulado',
    s3.os === 'android' && s3.apiMonitor && s3.interact,
    s3,
  );
  const ran: string[] = [];
  const app1 = { ProcessGuid: '{app-1}', ProcessId: '900', Image: 'com.teste.banco' };
  const events = [
    [1, { ...app1, CommandLine: 'com.teste.banco', User: 'u0_a251' }],
    [11, { ...app1, TargetFilename: '/data/user/0/com.teste.banco/files/payload.dex' }],
    [
      1,
      {
        ProcessGuid: '{app-2}',
        ProcessId: '901',
        Image: '/system/bin/sh',
        CommandLine: 'sh -c id',
        ParentProcessGuid: '{app-1}',
      },
    ],
  ].map(([id, data], i) => ({ id, rec: i + 1, time: `2026-12-24T01:00:0${i}.000000000Z`, data }));
  const hooked = [
    { image: 'com.teste.banco' },
    { t: Date.now(), i: 1, a: 'SmsManager.sendTextMessage', g: ['+5511', 'codigo 123'] },
    {
      t: Date.now(),
      i: 1,
      a: 'DexClassLoader.init',
      g: ['/data/user/0/com.teste.banco/files/payload.dex'],
    },
  ];
  mockGuest.linux = (script) => {
    ran.push(script);
    if (script.includes('AUTORUN_OK')) return 'AUTORUN_OK|com.teste.banco\n';
    if (script.includes('ready ] && echo')) return ran.length > 1 ? 'READY\n' : 'NEW\n';
    if (script.includes('SYSMON_OK')) return 'SYSMON_OK\n';
    if (script.includes('mon\ntrust')) return 'CA_OK\n';
    if (script.includes('mon\nread')) {
      return JSON.stringify({ now: '2026-12-24T01:01:00.000000000Z', events });
    }
    if (script.includes('mon\ncalls')) {
      const log = gzipSync(hooked.map((l) => `${JSON.stringify(l)}\n`).join('')).toString('base64');
      return `APIMON|900|100|${log}\nAPIMON_FIM\n`;
    }
    if (script.includes('clicks.jsonl')) {
      return `${JSON.stringify({ t: new Date().toISOString(), a: 'com.android.permissioncontroller', b: 'Permitir' })}\n`;
    }
    return '1 0 init /init\n';
  };
  mockNetwork.files.set(
    'ca',
    Buffer.from(
      `-----BEGIN CERTIFICATE-----\n${Buffer.from('certificado'.repeat(30)).toString('base64')}\n-----END CERTIFICATE-----\n`,
    ),
  );
  for (let i = 0; i < 3; i++) await autoRunTick();
  await collectArtifacts(s3.id);
  const done = await session(s3.id);
  ok(
    'coletor e ganchos enviados uma vez, a CA e a execução',
    done.autoRun === 'DONE' &&
      done.autoRunUser === 'com.teste.banco' &&
      done.tlsCaError === null &&
      mockNetwork.sent.map((f) => f.path.split('/').at(-1)).join() === 'mon,hooks.js,ca.pem',
    [done, mockNetwork.sent.map((f) => f.path)],
  );
  const android = (await call('GET', `/api/sandbox/${s3.id}/report`)).json();
  const ids = android.behaviors.map((b: { id: string }) => b.id);
  ok(
    'a árvore parte do pacote, com os comportamentos dos ganchos e os cliques',
    android.processes.length === 2 &&
      android.processes[1].parent === '{app-1}' &&
      ids.includes('smsSend') &&
      ids.includes('loadsDex') &&
      android.apiCalls[0].category === 'device' &&
      android.environment.clicks[0].button === 'Permitir',
    [ids, android.processes, android.environment.clicks],
  );
  const wrote = android.events.find((e: { kind: string }) => e.kind === 'file');
  ok(
    'relatório: quem gravou o arquivo, e quando',
    wrote?.pid === 900 && /payload\.dex$/.test(wrote.detail.path) && Boolean(wrote.time),
    wrote,
  );
  mockGuest.linux = null;
  for (const f of made) rmSync(join(stub, f));

  await app.close();
  console.log(fails ? `${fails} falha(s)` : 'Tudo certo');
  process.exit(fails ? 1 : 0);
}
main().catch((err) => {
  console.error(err);
  process.exit(1);
});

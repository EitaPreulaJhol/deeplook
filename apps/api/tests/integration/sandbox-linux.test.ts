// Modulo (os outros testes de integracao tambem declaram fails/ok no topo).
export {};

let fails = 0;
const ok = (label: string, cond: boolean | undefined, detail: unknown = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FALHA'} ${label}${cond ? '' : ' ' + JSON.stringify(detail)}`);
};

// Sandbox Linux e monitor de API (fase 4), com o runner simulado: a amostra ELF vai para o template
// Linux; a execucao, o Sysmon, os arquivos e o reinicio usam os comandos de la; e, no Windows, o
// monitor vai no CD, e as chamadas sao lidas aos poucos, sem repetir.
async function main() {
  process.env.SANDBOX_ENABLED = 'true';
  process.env.SANDBOX_MOCK = 'true';
  process.env.SANDBOX_TEMPLATE_VMID = '100';
  const { createHash } = await import('node:crypto');
  const { chmodSync, mkdtempSync, readFileSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { gzipSync } = await import('node:zlib');
  const bin = mkdtempSync(join(tmpdir(), 'deeplook-iso-bin-'));
  // genisoimage falso: anota o que iria no CD.
  writeFileSync(
    join(bin, 'genisoimage'),
    `#!/bin/sh\nfor last; do :; done\nls "$last" > ${bin}/cd.txt\nwhile [ "$1" != "-o" ]; do shift; done\necho iso > "$2"\n`,
  );
  chmodSync(join(bin, 'genisoimage'), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;

  const { hashPassword } = await import('../../src/lib/crypto');
  const { prisma } = await import('../../src/lib/prisma');
  const { ensureBucket } = await import('../../src/lib/s3');
  const { mockAutoRuns, mockGuest, mockNetwork, mockReset } =
    await import('../../src/lib/sandbox-mock');
  const { monitorAvailable } = await import('../../src/lib/api-monitor');
  const { collectArtifacts } = await import('../../src/lib/sandbox-artifacts');
  const { autoRunTick, autoRunTiming } = await import('../../src/lib/sandbox-autorun');
  const { recoverDropped } = await import('../../src/lib/sandbox-dropped');
  const { captureMemory } = await import('../../src/lib/sandbox-memdump');
  const { rebootGuest, rebootTick } = await import('../../src/lib/sandbox-reboot');
  const { initSandbox } = await import('../../src/lib/sandbox');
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

  // ---- 1. Sem template Linux: recusada com o motivo. Com ele, escolhido sozinho.
  const elf = Buffer.concat([
    Buffer.from('7f454c4602010100000000000000000002003e0001000000', 'hex'),
    Buffer.alloc(200, 1),
  ]);
  const e1 = await upload('bot', elf);
  const refused = await call('POST', `/api/entries/${e1}/sandbox`, { autoRun: true });
  ok(
    'sem template Linux: recusada, com o motivo',
    refused.statusCode === 409 && /template Linux/.test(refused.json().error),
    refused.json(),
  );
  mockNetwork.profiles = [{ id: 'linux-ubuntu', active: false, os: 'linux' }];
  const info = (await call('GET', `/api/entries/${e1}/sandbox`)).json();
  ok('o diálogo sabe que é de Linux', info.sampleOs === 'linux', info.sampleOs);
  const opened = await call('POST', `/api/entries/${e1}/sandbox`, {
    autoRun: true,
    args: '-d "a b"',
    memoryDump: true,
    interact: true,
    apiMonitor: true,
  });
  const s1 = await running(opened.json().session.id);
  ok(
    'template Linux, sem o que é só do Windows',
    s1.os === 'linux' &&
      s1.profile === 'linux-ubuntu' &&
      !s1.memoryDump &&
      !s1.interact &&
      !s1.apiMonitor,
    s1,
  );

  // ---- 2. A VM Linux: execucao, CA, Sysmon e arquivos pelos comandos dela.
  const ran: string[] = [];
  const G = (n: number) => `{0000-${n}}`;
  const at = (n: number) => `2026-12-24T01:00:${String(n).padStart(2, '0')}.000000000Z`;
  const drop = '#!/bin/sh\nsleep 1\n';
  const events = [
    [
      1,
      {
        ProcessGuid: G(1),
        ProcessId: '900',
        Image: '/tmp/bot',
        CommandLine: '/tmp/bot -d a b',
        ParentProcessGuid: G(0),
        ParentImage: '/usr/lib/systemd/systemd',
      },
    ],
    [
      11,
      { ProcessGuid: G(1), ProcessId: '900', Image: '/tmp/bot', TargetFilename: '/etc/cron.d/upd' },
    ],
    [
      3,
      {
        ProcessGuid: G(1),
        ProcessId: '900',
        Image: '/tmp/bot',
        DestinationIp: '198.18.0.11',
        DestinationPort: '4444',
      },
    ],
    [
      1,
      {
        ProcessGuid: G(2),
        ProcessId: '901',
        Image: '/usr/bin/dash',
        CommandLine: 'sh -c iptables -F',
        ParentProcessGuid: G(1),
        ParentImage: '/tmp/bot',
      },
    ],
  ].map(([id, data], i) => ({ id, rec: i + 1, time: at(i), data }));
  let boot = '2026-12-24T00:00:00Z';
  mockGuest.linux = (script) => {
    ran.push(script);
    if (script.includes('AUTORUN_OK')) return 'AUTORUN_OK|root\n';
    if (script.includes('SYSMON_OK')) return 'SYSMON_OK\n';
    if (script.includes('journalctl')) return `${JSON.stringify({ now: at(30), events })}\n`;
    if (script.includes('CA_OK')) return 'CA_OK\n';
    if (script.includes('DROP_OK')) {
      return `DROP_OK|${drop.length}|${createHash('sha256').update(drop).digest('hex')}\n`;
    }
    if (script.includes('base64')) return Buffer.from(drop).toString('base64');
    if (script.includes('REBOOT_OK')) return `REBOOT_OK|${boot}\n`;
    if (script.includes('BOOT|')) return `BOOT|${boot}|root\n`;
    return '1 0 systemd /sbin/init\n';
  };
  mockNetwork.files.set(
    'ca',
    Buffer.from(
      `-----BEGIN CERTIFICATE-----\n${Buffer.from('certificado'.repeat(30)).toString('base64')}\n-----END CERTIFICATE-----\n`,
    ),
  );
  for (let i = 0; i < 3; i++) await autoRunTick();
  const done = await session(s1.id);
  const launch = ran.findIndex((s) => s.includes('AUTORUN_OK'));
  ok(
    'executada como root, com os argumentos e a CA antes',
    done.autoRun === 'DONE' &&
      done.autoRunUser === 'root' &&
      done.autoRunSysmon === true &&
      done.tlsCaError === null &&
      done.scriptsAt === null &&
      ran[launch]?.includes(`set -- -d "a b"`) &&
      ran.findIndex((s) => s.includes('CA_OK')) < launch,
    { done, launch },
  );
  await collectArtifacts(s1.id);
  const behavior = (await call('GET', `/api/sandbox/${s1.id}/behavior`)).json();
  const ids = behavior.behaviors.map((b: { id: string }) => b.id);
  ok(
    'comportamentos do Linux pela mesma árvore',
    behavior.sample.found &&
      ['linuxCron', 'linuxDefenses', 'contactsInternet'].every((id) => ids.includes(id)),
    ids,
  );
  const procs = (await call('GET', `/api/sandbox/${s1.id}/processes`)).json();
  const [bot, shell] = procs.nodes;
  ok(
    'árvore de processos: pai, contagens e achados',
    procs.total === 2 &&
      bot.parent === null &&
      bot.counts.file === 1 &&
      bot.counts.network === 1 &&
      bot.behaviors.some((b: { id: string }) => b.id === 'linuxCron') &&
      shell.parent === bot.guid &&
      shell.cmd === 'sh -c iptables -F',
    procs,
  );
  const ofBot = (
    await call(
      'GET',
      `/api/sandbox/${s1.id}/timeline?scope=all&kinds=file,network,module&process=${encodeURIComponent(bot.guid)}`,
    )
  ).json();
  ok('a ficha traz só os eventos daquele processo', ofBot.total === 2, ofBot.events);
  await recoverDropped(s1.id);
  const files = (await call('GET', `/api/sandbox/${s1.id}/dropped`)).json().files;
  ok(
    'arquivo gravado vira amostra filha',
    files.length === 1 && files[0].path === '/etc/cron.d/upd' && files[0].childEntryId,
    files,
  );
  ok('dump de memória: não no Linux', (await captureMemory(s1.id)).reason === 'linux');
  await rebootGuest(s1.id);
  boot = '2026-12-24T02:00:00Z';
  await rebootTick();
  ok('reinício do Linux', (await session(s1.id)).rebootStatus === 'DONE');
  mockGuest.linux = null;

  // ---- 3. Monitor de API no Windows (com os binarios, que a imagem traz).
  const e2 = await upload('fatura.exe', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(300, 7)]));
  const s2 = await running(
    (await call('POST', `/api/entries/${e2}/sandbox`, { autoRun: true, apiMonitor: true })).json()
      .session.id,
  );
  const cd = readFileSync(join(bin, 'cd.txt'), 'utf8');
  ok(
    'o monitor vai no CD, se está na imagem',
    s2.apiMonitor === monitorAvailable() && cd.includes('wcm64.dll') === monitorAvailable(),
    { cd, available: monitorAvailable() },
  );
  await prisma.sandboxSession.update({ where: { id: s2.id }, data: { apiMonitor: true } });
  mockAutoRuns.length = 0;
  for (let i = 0; i < 3; i++) await autoRunTick();
  const launcher = Buffer.from(
    /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(mockAutoRuns[0]?.script ?? '')?.[1] ?? '',
    'base64',
  ).toString('utf16le');
  ok('a amostra abre pelo lançador do monitor', launcher.includes("'wcm64.exe'"), launcher);
  const block = (pid: number, end: number, lines: object[]) =>
    `APIMON|${pid}|${end}|${gzipSync(lines.map((l) => `${JSON.stringify(l)}\n`).join('')).toString('base64')}\r\n`;
  const T = Date.UTC(2026, 11, 24, 1, 0, 0);
  const mutex = { t: T + 1, i: 1, m: 1, a: 'CreateMutexA', g: ['Global\\Bot'], r: 9 };
  mockGuest.replies.set(
    'WIN_UPDATE_APIMON',
    block(700, 300, [
      { t: T, i: 1, image: 'C:\\Users\\a\\Downloads\\fatura.exe', bits: 32 },
      mutex,
      { t: T + 2, i: 1, a: 'CreateFileW', g: ['C:\\u\\User Data\\Default\\Login Data'], r: 5 },
      {
        t: T + 3,
        i: 1,
        a: 'CryptEncrypt',
        g: [{ n: 5, x: Buffer.from('a\0b\0c').toString('hex') }],
        r: 1,
      },
    ]) + 'APIMON_FIM\r\n',
  );
  await collectArtifacts(s2.id);
  mockGuest.replies.set(
    'WIN_UPDATE_APIMON',
    block(700, 420, [mutex, { t: T + 9, i: 1, a: 'send', g: [{ n: 2, x: '6f69' }], r: 2 }]),
  );
  await collectArtifacts(s2.id);
  const calls = (await call('GET', `/api/sandbox/${s2.id}/api-calls`)).json();
  const again = calls.calls.find((c: { api: string }) => c.api === 'CreateMutexA');
  ok(
    'chamadas sem repetir, com a contagem e a imagem na segunda leitura',
    calls.total === 4 &&
      again?.count === 2 &&
      again.fromMemory === true &&
      calls.calls.every((c: { image: string }) => c.image?.endsWith('fatura.exe')) &&
      calls.mutexes.join() === 'Global\\Bot',
    calls,
  );
  const reads = mockGuest.ran.filter((r) => r.marker === 'WIN_UPDATE_APIMON');
  ok(
    'a segunda leitura parte de onde a primeira parou',
    reads.at(-1)?.script.includes("'700' = 300"),
  );
  const memory = (await call('GET', `/api/sandbox/${s2.id}/api-calls?memory=true`)).json();
  ok('filtros', memory.total === 1 && memory.counts.file === 1, memory);
  const b2 = (await call('GET', `/api/sandbox/${s2.id}/behavior`)).json();
  const ids2 = b2.behaviors.map((b: { id: string }) => b.id);
  ok(
    'comportamentos pelas chamadas',
    ids2.includes('readsBrowser') && ids2.includes('memoryCode'),
    ids2,
  );
  ok(
    'usuário comum não vê',
    (await call('GET', `/api/sandbox/${s2.id}/api-calls`, undefined, cUser)).statusCode === 403,
  );

  await app.close();
  console.log(fails ? `${fails} falha(s)` : 'Tudo certo');
  process.exit(fails ? 1 : 0);
}
main().catch((err) => {
  console.error(err);
  process.exit(1);
});

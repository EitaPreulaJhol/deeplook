// Modulo (os outros testes de integracao tambem declaram fails/ok no topo).
export {};

let fails = 0;
const ok = (label: string, cond: boolean | undefined, detail: unknown = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FALHA'} ${label}${cond ? '' : ' ' + JSON.stringify(detail)}`);
};

// Dump de memoria dos processos da amostra (plans/novas-analises, item 3): o runner simulado faz o
// papel da VM (o MiniDump e a leitura em pedacos), e o servico extract de verdade le o minidump
// sintetico. Confere: os processos vem da arvore do Sysmon e so os vivos; o dump chega inteiro
// (SHA-256) no MinIO; sai da VM; a analise acha o PE injetado e o shellcode; o PE vira amostra
// filha; o download fica na auditoria; e o agendamento depois da execucao automatica.
async function main() {
  process.env.SANDBOX_ENABLED = 'true';
  process.env.SANDBOX_MOCK = 'true';
  process.env.SANDBOX_TEMPLATE_VMID = '100';
  const { join } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const { gunzipSync, gzipSync } = await import('node:zlib');
  const { GetObjectCommand } = await import('@aws-sdk/client-s3');
  const { env } = await import('../../src/env');
  const { hashPassword } = await import('../../src/lib/crypto');
  const { prisma } = await import('../../src/lib/prisma');
  const { ensureBucket, s3 } = await import('../../src/lib/s3');
  const { control } = await import('../../src/lib/sandbox-control');
  const { mockMemory, mockReset } = await import('../../src/lib/sandbox-mock');
  const { collectArtifacts } = await import('../../src/lib/sandbox-artifacts');
  const { captureMemory, memdumpIdle, memdumpTick, memdumpTiming } =
    await import('../../src/lib/sandbox-memdump');
  const { sysmonRow } = await import('../../src/lib/sysmon');
  const { syntheticMinidump } = await import('./minidump-fixture');
  await ensureBucket(3, 500);
  mockReset();
  env.EXTRACT_URL = 'http://localhost:53900';
  env.EXTRACT_TOKEN = '0123456789abcdef01';
  env.EMULATE_URL = '';
  env.ANDROID_URL = '';
  Object.assign(memdumpTiming, { serviceWaitMs: 30_000, retryEveryMs: 300 });

  const { buildApp } = await import('../../src/app');
  const app = await buildApp();
  await app.ready();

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
  const get = (url: string, c = cAna) => app.inject({ method: 'GET', url, headers: { cookie: c } });
  const post = (url: string, c = cAna) =>
    app.inject({ method: 'POST', url, headers: { cookie: c } });

  const entry = await prisma.entry.create({
    data: { type: 'FILE', title: 'fatura.exe', originalFilename: 'fatura.exe', ownerId: ana.id },
  });
  await control('/nodes/control/qemu/100/clone', {
    method: 'POST',
    body: { newid: 9000, name: 'dl-sandbox' },
  });
  await control('/nodes/control/qemu/9000/status/start', { method: 'POST' });
  const session = await prisma.sandboxSession.create({
    data: {
      entryId: entry.id,
      analystId: ana.id,
      node: 'control',
      vmid: 9000,
      name: 'dl-sandbox',
      status: 'RUNNING',
      expiresAt: new Date(Date.now() + 3600_000),
      startedAt: new Date(),
    },
  });
  // Duas coletas: a segunda lista de processos ja tem a fatura.exe (4410) e o powershell (4512),
  // e o Sysmon do simulador tem a arvore dos dois.
  await collectArtifacts(session.id);
  await collectArtifacts(session.id);

  // ---- 1. Permissoes e recusas.
  ok(
    'usuário comum não captura',
    (await post(`/api/sandbox/${session.id}/memory`, cUser)).statusCode === 403,
  );
  ok(
    'usuário comum não vê',
    (await get(`/api/sandbox/${session.id}/memory`, cUser)).statusCode === 403,
  );

  // ---- 2. VM que nao consegue o dump: a falha fica na linha de cada processo.
  const failed = await captureMemory(session.id);
  const rows = await prisma.sandboxMemoryDump.findMany({ where: { sessionId: session.id } });
  ok(
    'dois processos da árvore da amostra, cada falha com o motivo',
    failed.started === 2 &&
      rows.length === 2 &&
      rows.every((r) => r.status === 'FAILED' && /MiniDumpWriteDump falhou/.test(r.error ?? '')),
    rows,
  );
  await prisma.sandboxMemoryDump.deleteMany({ where: { sessionId: session.id } });

  // ---- 3. Captura de verdade (pela rota), com o minidump sintetico.
  const dump = syntheticMinidump(join(__dirname, '..', '.tmp', 'pe', 'emulado32.exe'));
  mockMemory.dump = dump;
  const res = await post(`/api/sandbox/${session.id}/memory`);
  ok('pedido aceito', res.statusCode === 202, res.body);
  for (let i = 0; i < 100; i++) {
    const busy = await prisma.sandboxMemoryDump.count({
      where: { sessionId: session.id, status: { in: ['CAPTURING'] } },
    });
    const any = await prisma.sandboxMemoryDump.count({ where: { sessionId: session.id } });
    if (any && !busy) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  await memdumpIdle();
  const view = (await get(`/api/sandbox/${session.id}/memory`)).json();
  const first = view.dumps?.[0];
  ok(
    'os dois PIDs da amostra despejados',
    JSON.stringify([...mockMemory.dumped].sort()) === JSON.stringify([4410, 4512]),
    mockMemory.dumped,
  );
  ok(
    'dump guardado e analisado',
    view.dumps?.length === 2 &&
      view.dumps.every((d: { status: string }) => d.status === 'DONE') &&
      first.size === dump.length &&
      /^[0-9a-f]{64}$/.test(first.sha256),
    view.dumps,
  );
  const stored = await prisma.sandboxMemoryDump.findFirst({ where: { sessionId: session.id } });
  const obj = await s3.send(
    new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: stored!.storageKey! }),
  );
  ok(
    'o MinIO tem o dump inteiro (gzip)',
    gunzipSync(Buffer.from(await obj.Body!.transformToByteArray())).equals(dump),
  );
  ok('o .gz sai da VM depois', mockMemory.cleaned.length === 2, mockMemory.cleaned.length);
  const regions = first?.result?.regions ?? [];
  ok(
    'regiões: o PE injetado (RWX) e o shellcode (RX); a imagem fica de fora',
    regions.length === 2 &&
      regions.some(
        (r: { kind: string; protect: string; carved?: string }) =>
          r.kind === 'pe' && r.protect === 'RWX' && r.carved,
      ) &&
      regions.some(
        (r: { kind: string; head: string }) => r.kind === 'code' && r.head.startsWith('fce889'),
      ),
    regions,
  );
  ok(
    'URLs da memória',
    first?.result?.urls?.includes('http://deeplook-memoria.top/beacon'),
    first?.result?.urls,
  );
  ok(
    'os bytes do PE não ficam no resultado',
    !JSON.stringify(first?.result ?? {}).includes('"data"'),
  );
  const children = (first?.children ?? []) as { entryId: string }[];
  const child = children[0]
    ? await prisma.entry.findUnique({
        where: { id: children[0].entryId },
        select: { parentEntryId: true, title: true, staticInfo: true },
      })
    : null;
  ok(
    'o PE achado vira amostra filha, um executável de verdade',
    child?.parentEntryId === entry.id &&
      /\(memória, 0x10000\)$/.test(child.title) &&
      (child.staticInfo as { detectedType?: { id?: string } } | null)?.detectedType?.id === 'pe',
    child,
  );

  // ---- 4. Download, com auditoria.
  const dl = await get(`/api/sandbox/${session.id}/memory/${first.id}/download`);
  ok('download do .gz', dl.statusCode === 200 && dl.headers['content-type'] === 'application/gzip');
  const audited = await prisma.auditEvent.count({
    where: { action: 'SANDBOX_MEMDUMP_DOWNLOADED' },
  });
  ok('download na auditoria', audited === 1, audited);
  ok(
    'dump de outro ambiente não',
    (await get(`/api/sandbox/${session.id}/memory/nao-existe/download`)).statusCode === 404,
  );

  // ---- 5. Agendada depois da execucao automatica: o tique captura uma vez so.
  await prisma.sandboxMemoryDump.deleteMany({ where: { sessionId: session.id } });
  mockMemory.dumped = [];
  await prisma.sandboxSession.update({
    where: { id: session.id },
    data: { memoryDump: true, memoryDumpAt: new Date(Date.now() - 1000) },
  });
  await memdumpTick();
  await memdumpIdle();
  await memdumpTick();
  const again = await prisma.sandboxSession.findUnique({ where: { id: session.id } });
  ok(
    'agendada: capturou uma vez e limpou a data',
    mockMemory.dumped.length === 2 && again?.memoryDumpAt === null,
    { dumped: mockMemory.dumped, at: again?.memoryDumpAt },
  );

  // ---- 6. Ambiente encerrado: a rota recusa.
  await prisma.sandboxSession.update({ where: { id: session.id }, data: { status: 'STOPPED' } });
  ok('ambiente encerrado', (await post(`/api/sandbox/${session.id}/memory`)).statusCode === 409);

  await prisma.$disconnect();
  // ---- Processo injetado pela amostra: despejado tambem, mesmo sem evento 1 (nasceu antes do
  // Sysmon); um processo critico do Windows, nunca.
  const other = await prisma.sandboxSession.update({
    where: { id: session.id },
    data: { status: 'RUNNING' },
    select: { id: true },
  });
  const thread = (rec: number, image: string, pid: string) =>
    sysmonRow({
      id: 8,
      rec,
      time: '2026-11-13T12:00:09.000Z',
      data: {
        SourceProcessGuid: '{a0000000-0000-0000-0000-000000004410}',
        SourceImage: 'D:\\fatura.exe',
        TargetProcessGuid: `{alvo-${pid}}`,
        TargetProcessId: pid,
        TargetImage: image,
      },
    });
  await prisma.sandboxSysmonEvent.createMany({
    data: [
      thread(900, 'C:\\Windows\\explorer.exe', '3020'),
      thread(901, 'C:\\Windows\\System32\\smss.exe', '612'),
    ].map((row) => ({ sessionId: other.id, ...row })),
  });
  mockMemory.dumped = [];
  await captureMemory(session.id);
  ok(
    'injetado: despejado logo depois da amostra; o processo crítico fica de fora',
    JSON.stringify(mockMemory.dumped) === JSON.stringify([4410, 3020, 4512]),
    mockMemory.dumped,
  );

  // ---- A amostra que terminou: o Windows deixou o dump dela, e ele e guardado uma vez so.
  const { mockGuest } = await import('../../src/lib/sandbox-mock');
  const { watchTick } = await import('../../src/lib/sandbox-watch');
  await memdumpIdle();
  await prisma.sandboxMemoryDump.deleteMany({ where: { sessionId: session.id } });
  const gz = gzipSync(dump);
  const left = [
    `EXIT|4410|fatura.exe\r\nDUMP_OK|${dump.length}|${gz.length}|${createHash('sha256').update(gz).digest('hex')}|C:\\Windows\\Temp\\deeplook-mem\\4410.dmp.gz\r\n`,
    `EXIT|77|fatura.exe\r\nDUMP_GRANDE|999999999999\r\n`,
  ];
  mockMemory.gz = gz;
  mockGuest.replies.set('WIN_UPDATE_EXITDUMP', () => left.shift() ?? 'EXIT_NONE\r\n');
  await prisma.sandboxSession.update({
    where: { id: session.id },
    data: { memoryDump: true, autoRun: 'DONE', autoRunAt: new Date() },
  });
  await watchTick();
  await memdumpIdle();
  const exits = await prisma.sandboxMemoryDump.findMany({
    where: { sessionId: session.id, trigger: 'exit' },
    orderBy: { pid: 'desc' },
  });
  ok(
    'fim do processo: o dump do Windows é guardado e analisado, com o caminho e o GUID do Sysmon',
    exits[0]?.pid === 4410 &&
      exits[0].status === 'DONE' &&
      exits[0].image === 'D:\\fatura.exe' &&
      exits[0].processGuid === '{a0000000-0000-0000-0000-000000004410}',
    { ...exits[0], size: null, storedSize: null, result: null },
  );
  ok(
    'fim do processo: grande demais, com o motivo',
    exits.length === 2 && exits[1].status === 'FAILED' && /teto/.test(exits[1].error ?? ''),
    { ...exits[1], size: null, storedSize: null },
  );
  mockGuest.replies.delete('WIN_UPDATE_EXITDUMP');

  // ---- Arquivos que a amostra gravou: viram amostras filhas; os outros, com o motivo.
  const { mockFiles } = await import('../../src/lib/sandbox-mock');
  const { droppedTick, recoverDropped } = await import('../../src/lib/sandbox-dropped');
  const wrote = (rec: number, path: string) =>
    sysmonRow({
      id: 11,
      rec,
      time: '2026-11-13T12:00:10.000Z',
      data: {
        ProcessGuid: '{a0000000-0000-0000-0000-000000004410}',
        Image: 'D:\\fatura.exe',
        TargetFilename: path,
      },
    });
  const P = 'C:\\Users\\Public\\';
  await prisma.sandboxSysmonEvent.createMany({
    data: ['stage3.ps1', 'copia.ps1', 'sumiu.exe', 'foto.png'].map((n, i) => ({
      sessionId: session.id,
      ...wrote(910 + i, P + n),
    })),
  });
  const stage = Buffer.from('Write-Host "segundo estagio"\r\n'.repeat(40_000));
  mockFiles.set(`${P}stage3.ps1`, stage);
  mockFiles.set(`${P}copia.ps1`, stage);
  await prisma.sandboxSession.update({
    where: { id: session.id },
    data: { droppedFilesAt: new Date(Date.now() - 1000) },
  });
  await droppedTick();
  const dropped = (await get(`/api/sandbox/${session.id}/dropped`, cAna)).json();
  const at = (n: string) =>
    dropped.files.find((f: { path: string }) => f.path === P + n) as
      { childEntryId: string | null; error: string | null; sha256: string } | undefined;
  const stageEntry = await prisma.entry.findUnique({
    where: { id: at('stage3.ps1')?.childEntryId ?? '' },
    select: { parentEntryId: true, originalFilename: true, sha256: true, fileSize: true },
  });
  ok(
    'arquivo gravado (em dois pedaços) vira amostra filha, com o nome e o hash',
    stageEntry?.parentEntryId === entry.id &&
      stageEntry?.originalFilename === 'stage3.ps1' &&
      stageEntry.sha256 === at('stage3.ps1')?.sha256 &&
      Number(stageEntry.fileSize) === stage.length,
    { stageEntry, dropped },
  );
  ok(
    'o mesmo conteúdo não cria outra; o que sumiu diz por quê; a imagem não é buscada',
    at('copia.ps1')?.childEntryId === at('stage3.ps1')?.childEntryId &&
      at('sumiu.exe')?.error === 'o arquivo não existe mais na VM' &&
      !at('foto.png') &&
      dropped.scheduledAt === null,
    dropped,
  );
  // De novo: o que tinha sumido voltou, um foi reescrito e outro, apagado.
  mockFiles.set(`${P}sumiu.exe`, Buffer.from('MZ voltou'));
  mockFiles.set(`${P}stage3.ps1`, Buffer.from('Write-Host "outra versao"'));
  mockFiles.delete(`${P}copia.ps1`);
  await recoverDropped(session.id);
  const retry = (await get(`/api/sandbox/${session.id}/dropped`, cAna)).json();
  const now = (n: string): string | null =>
    retry.files.find((f: { path: string }) => f.path === P + n)?.childEntryId;
  ok(
    'de novo: a versão nova entra, e o apagado mantém a amostra já recuperada',
    retry.files.length === dropped.files.length &&
      Boolean(now('sumiu.exe')) &&
      now('stage3.ps1') !== at('stage3.ps1')?.childEntryId &&
      now('copia.ps1') === at('copia.ps1')?.childEntryId,
    retry,
  );
  ok(
    'arquivos: usuário comum não vê nem pede',
    (await get(`/api/sandbox/${session.id}/dropped`, cUser)).statusCode === 403 &&
      (await post(`/api/sandbox/${session.id}/dropped`, cUser)).statusCode === 403,
  );

  await app.close();
  console.log(fails ? `\n${fails} falha(s)` : '\nTudo certo');
  process.exit(fails ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

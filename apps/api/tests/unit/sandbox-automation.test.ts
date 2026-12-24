import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

import { scriptBehaviors } from '../../src/lib/behavior';
import { autoKind } from '../../src/lib/sandbox-auto';
import { launcherScript } from '../../src/lib/sandbox-autorun';
import { ACCEPTS, helperCommand, parseClicks, PROCEEDS } from '../../src/lib/sandbox-interact';
import {
  parseScripts,
  pidOwner,
  scriptsReadCommand,
  scriptText,
  type ScriptView,
} from '../../src/lib/sandbox-scripts';

// Automacao do sandbox: scripts como rodaram, usuario simulado e fila automatica.

const packed = (lines: object[], cut = 0) =>
  `ruido\r\nSCRIPTS|${cut}|${gzipSync(lines.map((l) => JSON.stringify(l)).join('\n')).toString('base64')}\r\n`;
const line = (o: object) => ({ s: 'ps', t: '2026-12-24T01:00:00Z', p: 7, a: 'PowerShell', ...o });
const b64 = (s: string, enc: BufferEncoding = 'utf8') => Buffer.from(s, enc).toString('base64');

test('scripts: o bloco em partes vira um só, na ordem, e a parte que falta aparece', () => {
  const { scripts, cut } = parseScripts(
    packed([
      line({ i: 'x', k: 2, m: 2, z: 3, b: b64('fim') }),
      line({ i: 'x', k: 1, m: 2, z: 6, b: b64('começo ') }),
      line({ i: 'y', k: 1, m: 3, z: 1, b: b64('só a primeira') }),
      line({ s: 'amsi', a: 'VBScript', z: 90, b: b64('Set x', 'utf16le') }),
    ]),
  );
  assert.equal(cut, false);
  assert.deepEqual(
    scripts.map((s) => [s.source, scriptText(s.bytes), s.truncated]),
    [
      ['powershell', 'começo fim', false],
      ['powershell', 'só a primeira', true],
      ['amsi', 'Set x', true],
    ],
  );
  assert.equal(parseScripts('SCRIPTS|1|').cut, true);
  assert.throws(() => parseScripts('erro qualquer'), /resposta inesperada/);
});

test('conteúdo do AMSI: UTF-16, UTF-8 e binário', () => {
  assert.equal(scriptText(Buffer.from('Olá mundo', 'utf16le')), 'Olá mundo');
  assert.equal(scriptText(Buffer.from('Olá mundo')), 'Olá mundo');
  assert.equal(scriptText(Buffer.from([0x4d, 0x5a, 0x90, 0, 3])), null);
  assert.equal(scriptText(Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 7) % 256))), null);
});

test('a leitura começa um rastreamento novo antes de parar o antigo', () => {
  const script = Buffer.from(scriptsReadCommand(null).at(-1)!, 'base64').toString('utf16le');
  assert.ok(script.indexOf('logman.exe start') < script.indexOf('logman.exe stop'));
  assert.doesNotMatch(script, /TimeCreated\[/);
});

test('o dono do PID é o último processo que nasceu com ele antes da hora', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 24, 1, 0, s));
  const p = (guid: string, s: number) => ({
    pid: 10,
    time: at(s),
    guid,
    image: null,
    parent: null,
  });
  const owner = pidOwner([p('a', 1), p('b', 20)]);
  assert.equal(owner(10, at(5))?.guid, 'a');
  assert.equal(owner(10, at(25))?.guid, 'b');
  assert.equal(owner(10, at(0)), null);
  assert.equal(owner(null, at(5)), null);
});

test('comportamento por script: só os da amostra', () => {
  const view = (sample: boolean): ScriptView => ({
    id: '1',
    source: 'amsi',
    time: '2026-12-24T01:00:00Z',
    pid: 1,
    image: 'powershell.exe',
    sample,
    app: null,
    name: null,
    sha256: '',
    size: 1,
    truncated: false,
    text: 'x',
    childEntryId: null,
    analysis: {
      language: 'powershell',
      risk: 'high',
      urls: [],
      findings: [{ name: 'AmsiUtils', why: 'x', kind: 'evasion', layer: 0 }],
    },
  });
  assert.deepEqual(
    scriptBehaviors([view(true), view(false)]).map((b) => [b.id, b.count]),
    [['scriptEvades', 1]],
  );
  assert.deepEqual(scriptBehaviors([view(false)]), []);
});

test('botões: os que fazem a amostra andar, nunca os que a param', () => {
  for (const b of [
    'Next >',
    'Avançar',
    'Install now',
    'Executar assim mesmo',
    'Enable Content',
    'OK',
  ])
    assert.match(b, PROCEEDS, b);
  for (const b of [
    'Cancel',
    'Cancelar',
    'No',
    'Não',
    'Uninstall',
    'Desinstalar',
    "Don't install",
    'Back',
  ])
    assert.doesNotMatch(b, PROCEEDS, b);
  for (const b of ['I accept the agreement', 'Eu aceito os termos', 'Li e concordo com a licença'])
    assert.match(b, ACCEPTS, b);
  for (const b of ['I do not accept the agreement', 'Não aceito os termos', "I don't agree"])
    assert.doesNotMatch(b, ACCEPTS, b);
  // CreateProcess aceita 32767 caracteres.
  assert.ok(helperCommand(240).join(' ').length < 32_000);
});

test('cliques: linha cortada e lixo ficam de fora', () => {
  const ok = { t: '2026-12-24T01:00:00Z', p: 1, a: 'setup', w: 'Setup', b: 'Next' };
  const out = parseClicks(`\uFEFF${JSON.stringify(ok)}\r\nlixo\r\n{"t":"2026-12-24T0`);
  assert.deepEqual(out, [
    { time: '2026-12-24T01:00:00.000Z', app: 'setup', window: 'Setup', button: 'Next' },
  ]);
});

test('fila automática: o tipo pelo conteúdo e pelo nome', () => {
  const cases: [string, string | null, ReturnType<typeof autoKind>][] = [
    ['fatura.exe', 'pe', 'programs'],
    ['9f86d081884c7d65', 'pe', 'programs'],
    ['nota.pdf', 'pe', 'programs'],
    ['driver.sys', 'pe', null],
    ['setup.msi', 'ole', 'programs'],
    ['a.ps1', null, 'scripts'],
    ['pedido.docm', 'zip', 'documents'],
    ['foto.png', 'png', null],
    ['quebrado.exe', null, null],
    ['programa', 'elf', 'programs'],
  ];
  for (const [name, type, kind] of cases) assert.equal(autoKind(name, type), kind, name);
});

test('programa enviado sem extensão ganha a que falta ao abrir', () => {
  const s = launcherScript('9f86d081', { extension: '.exe' });
  assert.match(s, /\$dst = Join-Path \$dir \(\$name \+ '\.exe'\)/);
  assert.match(launcherScript('9f86d081', { extension: '.dll' }), /rundll32/);
  assert.match(launcherScript('a.exe'), /\$dst = Join-Path \$dir \$name\n/);
});

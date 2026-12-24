import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildSampleTree, registeredBy, type TreeEvent } from '../../src/lib/sample-tree';

// Os processos da amostra (lib/sample-tree.ts): alem de pai e filho, injecao, arquivo gravado,
// tarefa agendada, servico, WMI e MSI, sem puxar o Windows inteiro.

const SVCHOST = 'C:\\Windows\\System32\\svchost.exe';
const at = (s: number) => new Date(Date.UTC(2026, 10, 13, 12, 0, s));
const ev = (s: number, eventId: number, data: Record<string, string>): TreeEvent => ({
  eventId,
  time: at(s),
  data,
});
const proc = (s: number, guid: string, image: string, cmd: string, parent = 'x', by = '') =>
  ev(s, 1, {
    ProcessGuid: guid,
    ProcessId: String(s + 100),
    Image: image,
    CommandLine: cmd,
    ParentProcessGuid: parent,
    ParentImage: by,
  });
const file = (s: number, guid: string, path: string) =>
  ev(s, 11, { ProcessGuid: guid, TargetFilename: path });
const thread = (s: number, from: string, to: string, image: string) =>
  ev(s, 8, {
    SourceProcessGuid: from,
    TargetProcessGuid: to,
    TargetImage: image,
    TargetProcessId: '3020',
  });

const EXPLORER = proc(0, 'exp', 'C:\\Windows\\explorer.exe', 'explorer.exe');
const SAMPLE = proc(10, 'amo', 'C:\\D\\fatura.exe', '"C:\\D\\fatura.exe"', 'exp');
const build = (...events: TreeEvent[]) =>
  buildSampleTree([EXPLORER, SAMPLE, ...events], 'fatura.exe');
const via = (tree: ReturnType<typeof build>, guid: string) => tree.members.get(guid)?.via;

test('nome e parentesco: a amostra e os descendentes, sem o explorer que a abriu', () => {
  const tree = build(
    proc(12, 'neto', 'C:\\w\\whoami.exe', 'whoami', 'filho'),
    proc(11, 'filho', 'C:\\w\\cmd.exe', 'cmd /c whoami', 'amo'),
    proc(13, 'win', SVCHOST, 'svchost.exe -k netsvcs', 'srv', 'C:\\Windows\\services.exe'),
  );
  assert.deepEqual(tree.guids().sort(), ['amo', 'filho', 'neto']);
  assert.deepEqual(tree.linked(), []);
});

test('sem a amostra no Sysmon, nada é dela', () => {
  assert.equal(buildSampleTree([EXPLORER], 'fatura.exe').size, 0);
  assert.equal(buildSampleTree([EXPLORER, SAMPLE], '').size, 0);
});

test('injeção: o processo conta só a partir da thread remota', () => {
  const tree = build(
    proc(5, 'antes', 'C:\\w\\notepad.exe', 'notepad', 'exp'),
    thread(20, 'amo', 'exp', 'C:\\Windows\\explorer.exe'),
    proc(25, 'depois', 'C:\\w\\cmd.exe', 'cmd', 'exp'),
  );
  assert.equal(via(tree, 'exp'), 'injection');
  assert.equal(tree.has('exp', at(19)), false);
  assert.equal(tree.has('exp', at(20)), true);
  assert.equal(via(tree, 'antes'), undefined);
  assert.equal(via(tree, 'depois'), 'child');
  assert.deepEqual(
    tree.linked().map((m) => [m.via, m.pid, m.by]),
    [['injection', 3020, 'C:\\D\\fatura.exe']],
  );
});

test('thread remota entre processos do Windows não liga nada', () => {
  assert.deepEqual(build(thread(20, 'win', 'exp', 'C:\\Windows\\explorer.exe')).guids(), ['amo']);
});

test('arquivo gravado pela amostra: quem o roda é dela, só depois de gravado', () => {
  const path = 'C:\\ProgramData\\upd.exe';
  const tree = build(
    proc(11, 'cedo', path, path, 'srv', SVCHOST),
    file(15, 'amo', path),
    file(15, 'amo', 'C:\\ProgramData\\a.vbs'),
    file(15, 'win', 'C:\\ProgramData\\outro.exe'),
    proc(30, 'tarefa', path.toUpperCase(), path, 'srv', SVCHOST),
    proc(31, 'script', 'C:\\w\\wscript.exe', 'wscript "C:\\ProgramData\\a.vbs"', 'srv', SVCHOST),
    proc(32, 'alheio', 'C:\\ProgramData\\outro.exe', 'outro', 'srv', SVCHOST),
    // Em cadeia: o que o processo ligado abre e grava tambem.
    file(40, 'tarefa', 'C:\\ProgramData\\dois.exe'),
    proc(41, 'dois', 'C:\\ProgramData\\dois.exe', 'dois', 'srv', SVCHOST),
  );
  assert.deepEqual(tree.guids().sort(), ['amo', 'dois', 'script', 'tarefa']);
  assert.equal(via(tree, 'dois'), 'dropped');
});

test('comando agendado ou de serviço, aberto pelo svchost ou pelo services', () => {
  const tree = build(
    proc(
      11,
      'sch',
      'C:\\w\\schtasks.exe',
      'schtasks /create /tn upd /sc minute /tr "powershell -w hidden -enc SQBFAFgA"',
      'amo',
    ),
    proc(
      30,
      'ps',
      'C:\\w\\powershell.exe',
      'C:\\w\\powershell.EXE -w hidden -enc SQBFAFgA',
      's',
      SVCHOST,
    ),
    proc(31, 'win', SVCHOST, 'svchost.exe -k netsvcs', 's', 'C:\\Windows\\services.exe'),
    proc(32, 'outro', 'C:\\w\\powershell.exe', 'powershell -enc OUTRO123', 's', SVCHOST),
  );
  assert.equal(via(tree, 'ps'), 'command');
  assert.equal(via(tree, 'win'), undefined);
  assert.equal(via(tree, 'outro'), undefined);
});

test('registeredBy: o programa pelo nome, os argumentos inteiros', () => {
  const by = 'sc create upd binPath= "cmd.exe /c start C:\\a b\\x.exe"';
  assert.equal(registeredBy('C:\\Windows\\cmd.exe /c start C:\\a b\\x.exe', by), true);
  assert.equal(registeredBy('cmd.exe /c start C:\\outro.exe', by), false);
  assert.equal(registeredBy('calc.exe', 'schtasks /create /tn a /tr calc.exe'), true);
  // Nao registra nada: abrir por ele seria parentesco.
  assert.equal(registeredBy('calc.exe', 'cmd /c calc.exe'), false);
  assert.equal(registeredBy('', by), false);
});

test('WMI e Windows Installer: só depois da amostra', () => {
  const WMI = 'C:\\Windows\\System32\\wbem\\WmiPrvSE.exe';
  const SERVICES = 'C:\\Windows\\System32\\services.exe';
  const MSIEXEC = 'C:\\Windows\\System32\\msiexec.exe';
  const wmi = build(
    proc(3, 'antes', 'C:\\w\\a.exe', 'a', 'w', WMI),
    proc(20, 'wmi', 'C:\\w\\cmd.exe', 'cmd /c ver', 'w', WMI),
    proc(21, 'wer', 'C:\\w\\WerFault.exe', 'werfault', 'w', WMI),
    proc(22, 'msi', MSIEXEC, 'msiexec.exe /V', 's', SERVICES),
  );
  assert.deepEqual(wmi.guids().sort(), ['amo', 'wmi']);
  const msi = buildSampleTree(
    [
      proc(10, 'inst', MSIEXEC, 'msiexec /i "C:\\D\\fatura.msi"', 'exp'),
      proc(12, 'serv', MSIEXEC, 'msiexec.exe /V', 's', SERVICES),
      proc(13, 'acao', 'C:\\w\\rundll32.exe', 'rundll32 x', 'serv', MSIEXEC),
    ],
    'fatura.msi',
  );
  assert.equal(via(msi, 'serv'), 'msi');
  assert.equal(via(msi, 'acao'), 'child');
});

test('link: o ajudante do navegador que fala com o site entra, mesmo sem o evento de criação', () => {
  const EDGE = 'C:\\P\\msedge.exe';
  const net = (s: number, guid: string, image: string) =>
    ev(s, 22, { ProcessGuid: guid, ProcessId: '7', Image: image, QueryName: 'site.com' });
  const events = [
    net(1, 'antes', EDGE),
    proc(10, 'nav', EDGE, `"${EDGE}" "https://site.com/login"`),
    net(12, 'rede', EDGE),
    net(12, 'win', SVCHOST),
  ];
  assert.deepEqual(buildSampleTree(events, 'https://site.com/login', true).guids(), [
    'nav',
    'rede',
  ]);
  assert.deepEqual(buildSampleTree(events, 'https://site.com/login').guids(), ['nav']);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

import { categoryOf, MONITOR_DIR, parseCalls, parseCallsRead } from '../../src/lib/api-monitor';
import { CALL_RULES, callBehaviors, type StoredCall } from '../../src/lib/behavior';
import { autoRunCommand, launcherScript } from '../../src/lib/sandbox-autorun';

// Monitor de API (lib/api-monitor.ts e apimon/). As linhas sao as que a DLL escreveu no Wine.

const hex = (s: string, enc: BufferEncoding = 'utf8') => Buffer.from(s, enc).toString('hex');

test('registro: imagem, texto antes de cifrar, código em memória e total', () => {
  const calls = parseCalls(
    380,
    [
      '{"t":1798072565950,"i":388,"image":"C:\\\\a\\\\x.exe","bits":64}',
      `{"t":1798072565994,"i":384,"a":"BCryptEncrypt","g":[{"n":32,"x":"${hex('senha="s3gr3d0"')}0000"}],"r":0}`,
      '{"t":1798072565995,"i":384,"m":1,"a":"CreateMutexA","g":["Global\\\\DaMemoria"],"r":108}',
      '{"t":1798072567737,"i":384,"a":"GetAsyncKeyState","total":700}',
      '{"t":1,"a":"cort',
      '{"t":1,"a":"<b>nao e funcao</b>","g":[]}',
    ].join('\n'),
    null,
  );
  assert.deepEqual(
    calls.map((c) => [c.api, c.image, c.fromMemory, c.count]),
    [
      ['BCryptEncrypt', 'C:\\a\\x.exe', false, 1],
      ['CreateMutexA', 'C:\\a\\x.exe', true, 1],
      ['GetAsyncKeyState', 'C:\\a\\x.exe', false, 700],
    ],
  );
  assert.deepEqual(calls[0].args, [{ size: 32, text: 'senha="s3gr3d0"' }]);
});

test('buffers: UTF-16, binário e vazio', () => {
  const arg = (x: string, n = 4) =>
    parseCalls(1, `{"t":1,"a":"send","g":[{"n":${n},"x":"${x}"}]}`, null)[0].args[0];
  assert.deepEqual(arg(hex('chave', 'utf16le'), 10), { size: 10, text: 'chave' });
  assert.deepEqual(arg('00ff8001'), { size: 4, hex: '00ff8001' });
  assert.deepEqual(arg('', 9), { size: 9 });
});

test('leitura: um bloco por processo, com o novo fim', () => {
  const gz = (s: string) => gzipSync(s).toString('base64');
  const out = `lixo\r\nAPIMON|77|54|${gz('a\n')}\r\nAPIMON|380|261|${gz('b\n')}\r\nAPIMON_FIM\r\n`;
  assert.deepEqual(parseCallsRead(out), [
    { pid: 77, end: 54, log: 'a\n' },
    { pid: 380, end: 261, log: 'b\n' },
  ]);
});

test('categorias', () => {
  const cases: [string, string][] = [
    ['CryptDecrypt', 'crypto'],
    ['BCryptEncrypt', 'crypto'],
    ['WinHttpSendRequest', 'network'],
    ['GetClipboardData', 'input'],
    ['CreateRemoteThreadEx', 'memory'],
    ['RegOpenKeyExW', 'registry'],
    ['CreateMutexW', 'mutex'],
    ['CreateServiceW', 'system'],
    ['CreateProcessInternalW', 'execution'],
    ['IsDebuggerPresent', 'environment'],
    ['SmsManager.sendTextMessage', 'device'],
    ['Cipher.doFinal', 'crypto'],
    ['URL.openConnection', 'network'],
    ['DexClassLoader.init', 'execution'],
    ['PackageManager.setComponentEnabledSetting', 'system'],
    ['PackageManager.getInstalledPackages', 'environment'],
  ];
  for (const [api, category] of cases) assert.equal(categoryOf(api), category, api);
});

const call = (api: string, args: StoredCall['args'] = [], extra: Partial<StoredCall> = {}) => ({
  api,
  args,
  pid: 1,
  image: 'x.exe',
  fromMemory: false,
  count: 1,
  time: new Date(0),
  ...extra,
});

test('cada comportamento por chamada, e o uso comum de fora', () => {
  const positive: [string, StoredCall][] = [
    ['readsBrowser', call('CreateFileW', ['C:\\u\\Chrome\\User Data\\Default\\Login Data'])],
    ['readsWallet', call('FindFirstFileW', ['C:\\u\\Exodus\\*'])],
    ['readsSecrets', call('CreateFileW', ['C:\\u\\FileZilla\\recentservers.xml'])],
    [
      'readsMailProfiles',
      call('RegOpenKeyExW', [
        'HKCU',
        'Software\\Microsoft\\Office\\16.0\\Outlook\\Profiles\\Outlook',
      ]),
    ],
    [
      'listsSoftware',
      call('RegOpenKeyExW', ['HKLM', 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall']),
    ],
    ['readsMachineId', call('RegQueryValueExW', ['MachineGuid'])],
    ['knownMutex', call('CreateMutexW', ['Rmc-AB12CD'])],
    ['unprotectsData', call('CryptUnprotectData', [{ size: 3 }])],
    ['keylogger', call('SetWindowsHookExW', [13, 0])],
    ['keylogger', call('GetAsyncKeyState', [], { count: 700 })],
    ['clipboard', call('GetClipboardData', [13])],
    ['screenshot', call('BitBlt', [1920, 1080, '0xcc0020'])],
    ['checksVm', call('RegOpenKeyExW', ['HKLM', 'SOFTWARE\\Oracle\\VirtualBox Guest Additions'])],
    ['checksDebugger', call('IsDebuggerPresent')],
    ['checksLanguage', call('GetKeyboardLayoutList', [0])],
    ['memoryCode', call('CreateMutexA', ['x'], { fromMemory: true })],
    // Android.
    ['smsSend', call('SmsManager.sendTextMessage', ['+55119', 'codigo'])],
    ['smsRead', call('ContentResolver.query', ['content://sms/inbox'])],
    ['contactsRead', call('ContentResolver.query', ['content://com.android.contacts/contacts'])],
    ['overlay', call('WindowManager.addView', [2038])],
    [
      'accessibility',
      call('Activity.startActivity', ['android.settings.ACCESSIBILITY_SETTINGS', null]),
    ],
    ['deviceAdmin', call('Activity.startActivity', ['android.app.action.ADD_DEVICE_ADMIN', null])],
    ['hidesIcon', call('PackageManager.setComponentEnabledSetting', ['com.x/.Main', 2])],
    ['loadsDex', call('DexClassLoader.init', ['/data/user/0/com.x/files/p.dex'])],
    ['installsApp', call('PackageInstaller.commit')],
    ['spiesCamera', call('AudioRecord.startRecording')],
    ['readsNotifications', call('NotificationListener.getActiveNotifications')],
    ['tracksLocation', call('LocationManager.getLastKnownLocation', ['gps'])],
    ['readsDeviceId', call('TelephonyManager.getImei')],
    ['checksRoot', call('File.exists', ['/system/bin/su'])],
  ];
  for (const [id, c] of positive) {
    assert.ok(
      callBehaviors([c]).some((b) => b.id === id),
      id,
    );
  }
  assert.deepEqual(
    CALL_RULES.map((r) => r.id).filter((id) => !positive.some(([p]) => p === id)),
    [],
  );
  assert.deepEqual(
    callBehaviors([
      call('CreateFileW', ['C:\\u\\nota.txt']),
      call('GetAsyncKeyState', [1], { count: 2 }),
      call('BitBlt', [32, 32, '0xcc0020']),
      call('SetWindowsHookExW', [5, 0]),
      call('CreateMutexW', ['Global\\MeuPrograma']),
      call('RegQueryValueExW', ['MachineGuid'], { image: 'C:\\Windows\\System32\\cmd.exe' }),
    ]),
    [],
  );
});

test('lançador: a amostra abre pelo monitor; documento, como sempre; e o comando cabe', () => {
  const exe = launcherScript('a.exe', { monitor: true });
  assert.ok(exe.includes(`$mon = '${MONITOR_DIR}'`));
  // Copiado antes de o CD ser ejetado.
  assert.ok(exe.indexOf('wcm64.dll') < exe.indexOf('Eject'));
  assert.doesNotMatch(launcherScript('a.exe'), /wcm64/);
  const longest = autoRunCommand(`${'n'.repeat(120)}.dll`, {
    args: 'á'.repeat(300),
    dllExport: 'f'.repeat(200),
    monitor: true,
  });
  assert.ok(longest.join(' ').length < 32_000, String(longest.join(' ').length));
});

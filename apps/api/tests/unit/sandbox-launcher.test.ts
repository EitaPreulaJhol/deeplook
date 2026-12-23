import assert from 'node:assert/strict';
import { test } from 'node:test';

import { autoRunCommand, launcherScript } from '../../src/lib/sandbox-autorun';

// Como o lancador abre a amostra (lib/sandbox-autorun.ts): argumentos e funcao da DLL.

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

test('sem opções: o explorer abre pela associação', () => {
  const s = launcherScript('fatura.exe');
  assert.match(s, /default \{ Start-Process -FilePath 'explorer\.exe'/);
  assert.doesNotMatch(s, /\$extra|rundll32/);
});

test('argumentos: em Base64, nunca soltos no script, e o arquivo aberto direto', () => {
  const evil = `/x '; Stop-Computer ’ "a b" $(calc)`;
  const s = launcherScript('fatura.exe', { args: evil });
  assert.ok(s.includes(b64(evil)));
  assert.ok(!s.includes('Stop-Computer'));
  assert.match(s, /default \{ Start-Process -FilePath \$dst .*-ArgumentList \$extra \}/);
});

test('DLL: o rundll32 chama a função, ou a primeira', () => {
  assert.ok(launcherScript('a.DLL').includes(b64('#1')));
  const s = launcherScript('a.dll', { dllExport: 'Iniciar', args: 'x' });
  assert.ok(s.includes(b64('Iniciar')));
  assert.match(s, /Start-Process rundll32\.exe .*',' \+ \$export \+ ' ' \+ \$extra/);
  // Uma DLL com outra extensao: a funcao pedida ja diz que e uma DLL.
  assert.match(launcherScript('a.bin', { dllExport: '#3' }), /rundll32/);
});

test('o comando cabe na linha de comando do Windows, mesmo no pior caso', () => {
  const command = autoRunCommand(`${'n'.repeat(120)}.dll`, {
    args: 'á'.repeat(300),
    dllExport: 'f'.repeat(200),
  });
  // CreateProcess aceita 32767 caracteres.
  assert.ok(command.join(' ').length < 32_000, String(command.join(' ').length));
});

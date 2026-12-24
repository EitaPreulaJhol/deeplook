import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { categoryOf } from '../../src/lib/api-monitor';
import {
  androidAutoRunCommand,
  androidBootCommand,
  androidCallsCommand,
  androidProbeCommand,
  androidRebootCommand,
} from '../../src/lib/sandbox-android';
import { sampleOs } from '../../src/lib/sandbox-linux';
import { LOCALES } from '../../src/lib/sandbox-locale';

// Sandbox Android (lib/sandbox-android.ts e androidmon/).

test('o sistema da amostra', () => {
  assert.equal(sampleOs('banco.apk', 'apk'), 'android');
  assert.equal(sampleOs('9f86d081', 'apk'), 'android');
  assert.equal(sampleOs('banco.xapk', 'zip'), 'android');
});

test('os comandos são shell válido, com nome hostil', () => {
  const commands = [
    androidProbeCommand(),
    androidBootCommand(),
    androidRebootCommand(),
    androidAutoRunCommand(`a'b; $(touch x) "c.apk`, { hooks: true, interactMinutes: 5 }),
    androidAutoRunCommand('banco.apk', { hooks: false, interactMinutes: 0 }),
  ];
  for (const [shell, flag, script] of commands) {
    assert.equal(shell, '/system/bin/sh');
    assert.equal(flag, '-c');
    execFileSync('sh', ['-n', '-c', script]);
  }
  const [, , hooked] = androidAutoRunCommand('a.apk', { hooks: true, interactMinutes: 5 });
  // Parado ate os ganchos entrarem.
  assert.match(hooked, /am start -D /);
  assert.match(hooked, /mon click 5 /);
  const [, , plain] = androidAutoRunCommand('a.apk', { hooks: false, interactMinutes: 0 });
  assert.doesNotMatch(plain, /-D |mon (?:hook|click)/);
});

test('leitura das chamadas: só números na linha de comando', () => {
  assert.deepEqual(androidCallsCommand({ '12': 340, '1; rm': 3, '13': NaN }).slice(3), ['12:340']);
});

test('cada gancho tem uma categoria própria', () => {
  const hooks = readFileSync(join(__dirname, '../../androidmon/hooks.js'), 'utf8');
  const names = [...hooks.matchAll(/'((?:[A-Z]\w+)\.[a-z]\w+)'/g)].map((m) => m[1]);
  assert.ok(names.length > 20);
  // As checagens de ambiente sao as unicas que podem cair na categoria que sobra.
  const probes = /^(?:PackageManager\.getInst|File\.|SystemProperties\.|Debug\.)/;
  for (const name of names) {
    assert.equal(categoryOf(name) === 'environment', probes.test(name), name);
  }
});

test('países: fuso que existe nos dois sistemas', () => {
  for (const [id, l] of Object.entries(LOCALES)) {
    assert.doesNotThrow(() => new Intl.DateTimeFormat(id, { timeZone: l.iana }), id);
    assert.match(l.windows, /Time/, id);
  }
});

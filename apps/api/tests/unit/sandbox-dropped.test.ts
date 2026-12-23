import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseDropLine, pickDropped } from '../../src/lib/sandbox-dropped';
import { psQuote } from '../../src/lib/sandbox-memdump';

// Arquivos gravados pela amostra (lib/sandbox-dropped.ts): quais buscar e a resposta da VM.

test('escolhe programas primeiro, sem ruído, sem repetir e até o teto', () => {
  const pick = (paths: string[], max = 10) =>
    pickDropped(
      paths.map((path) => ({ path, image: null })),
      max,
    ).map((f) => f.path);
  assert.deepEqual(
    pick([
      'C:\\t\\a.tmp',
      'C:\\t\\b.zip',
      'C:\\t\\c.exe',
      'C:\\T\\C.EXE',
      'C:\\t\\sem-extensao',
      'C:\\Users\\a\\foto.png',
      'C:\\Users\\a\\nota.docx.lokd',
      'C:\\Windows\\Prefetch\\C.EXE-1.pf',
      'C:\\t\\__PSScriptPolicyTest_x.ps1',
      '\\Device\\pipe.exe',
      'C:\\t\\d.js',
    ]),
    ['C:\\t\\c.exe', 'C:\\t\\d.js', 'C:\\t\\b.zip', 'C:\\t\\a.tmp', 'C:\\t\\sem-extensao'],
  );
  assert.equal(pick(Array.from({ length: 30 }, (_, i) => `C:\\${i}.dll`)).length, 10);
});

test('a resposta da VM', () => {
  const sha256 = 'a'.repeat(64);
  assert.deepEqual(parseDropLine(`DROP_OK|12|${sha256}\r\n`), { ok: true, size: 12, sha256 });
  const error = (line: string) => {
    const r = parseDropLine(line);
    return r.ok ? null : r.error;
  };
  assert.equal(error(`DROP_OK|0|${sha256}`), 'arquivo vazio');
  assert.equal(error('DROP_SUMIU'), 'o arquivo não existe mais na VM');
  assert.match(error('DROP_GRANDE|104857600') ?? '', /^arquivo de 100 MB/);
  assert.equal(error('lixo'), 'resposta inesperada da VM ao ler o arquivo');
});

test('nome de arquivo hostil não sai das aspas do PowerShell', () => {
  assert.equal(psQuote("a'b\u2019; calc"), "'a''b\u2019\u2019; calc'");
});

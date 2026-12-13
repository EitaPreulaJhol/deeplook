import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isCommonMutex, markCommonMutexes, mutexPivots } from '../../src/lib/mutex';

test('mutexes do proprio Windows sao comuns; os da amostra nao', () => {
  for (const name of [
    'Local\\SM0:4410:304:WilStaging_02',
    'Local\\SM0:812:120:WilError_03',
    'Local\\ZonesCounterMutex',
    'Local\\ZoneAttributeCacheCounterMutex',
    'Local\\MSCTF.Asm.MutexDefault1',
    'Local\\!IETld!Mutex',
    'Local\\WininetStartupMutex',
    'Local\\_!MSFTHISTORY!_',
    'Local\\c:!users!ana!appdata!local!microsoft!windows!inetcache!ie!',
    'DBWinMutex',
    'RasPbFile',
    '',
  ]) {
    assert.equal(isCommonMutex(name), true, name);
  }
  for (const name of [
    'Local\\DLK-7f3a9c-RUN',
    'Global\\8e1b3f0c-AsyncRAT',
    'QSR_MUTEX_0kBRNrRz5TDLEQouI0',
    'Local\\PolicyUpdater',
  ]) {
    assert.equal(isCommonMutex(name), false, name);
  }
});

test('pivos MUTEX: sem os comuns, sem repetir, de todos os dumps', () => {
  const pivots = mutexPivots([
    { mutexes: ['Local\\DLK-7f3a9c-RUN', 'Local\\SM0:4410:304:WilStaging_02'] },
    null,
    {},
    { mutexes: ['Local\\DLK-7f3a9c-RUN', 'Global\\DLK-second'] },
  ]);
  assert.deepEqual(pivots, [
    { kind: 'MUTEX', value: 'Local\\DLK-7f3a9c-RUN' },
    { kind: 'MUTEX', value: 'Global\\DLK-second' },
  ]);
});

test('a leitura marca os mutexes comuns e deixa o resto igual', () => {
  const marked = markCommonMutexes({
    urls: [],
    handles: [
      { type: 'mutex', name: 'Local\\DLK-7f3a9c-RUN', count: 2 },
      { type: 'mutex', name: 'Local\\ZonesCounterMutex', count: 1 },
      { type: 'event', name: 'Global\\DLK-ready', count: 1 },
    ],
  });
  assert.deepEqual(marked.handles, [
    { type: 'mutex', name: 'Local\\DLK-7f3a9c-RUN', count: 2, common: false },
    { type: 'mutex', name: 'Local\\ZonesCounterMutex', count: 1, common: true },
    { type: 'event', name: 'Global\\DLK-ready', count: 1 },
  ]);
  // Dump analisado antes (sem handles) e resultado vazio passam sem mudar.
  assert.deepEqual(markCommonMutexes({ urls: ['x'] }), { urls: ['x'] });
  assert.equal(markCommonMutexes(null), null);
});

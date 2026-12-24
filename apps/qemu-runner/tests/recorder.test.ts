import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { Recorder } from '../src/recorder';

const screen = (n: number) =>
  Buffer.concat([Buffer.from('P6\n2 1\n255\n'), Buffer.from([n, 0, 0, 0, 0, n])]);

test('gravação: só quando a tela muda, e cobre a execução inteira ao encher', async () => {
  let color = 0;
  const limits = { everyMs: 1000, frames: 6, bytes: 1 << 20 };
  const recorder = new Recorder(
    join(mkdtempSync(join(tmpdir(), 'dlrec-')), 'recording'),
    () => (color < 0 ? Promise.reject(new Error('desligando')) : Promise.resolve(screen(color))),
    limits,
  );
  await recorder.tick(1000);
  await recorder.tick(2000);
  assert.deepEqual(
    recorder.frames.map((f) => f.at),
    [1000],
  );
  for (let i = 1; i <= 6; i++) {
    color = i;
    await recorder.tick(2000 + i * 1000);
  }
  // O setimo encheu: metade sai, o primeiro e o ultimo ficam, e o intervalo dobra.
  assert.deepEqual(
    recorder.frames.map((f) => f.at),
    [1000, 4000, 6000, 8000],
  );
  assert.equal(limits.everyMs, 2000);
  assert.ok(existsSync(recorder.file(8000)) && !existsSync(recorder.file(3000)));
  color = -1;
  await recorder.tick(9000);
  assert.equal(recorder.frames.length, 4);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AXIS_MAX, humanPath, moveMouse } from '../src/mouse';

test('caminho: chega ao destino, dentro da tela, em curva e sem salto', () => {
  const from = { x: 1000, y: 1000 };
  const to = { x: 30000, y: 20000 };
  for (let i = 0; i < 50; i++) {
    const path = humanPath(from, to, 30);
    assert.deepEqual(path.at(-1), to);
    assert.ok(path.every((p) => p.x >= 0 && p.y >= 0 && p.x <= AXIS_MAX && p.y <= AXIS_MAX));
    let last = from;
    for (const p of path) {
      assert.ok(Math.hypot(p.x - last.x, p.y - last.y) < 4000);
      last = p;
    }
  }
});

test('mexe pelo tablet, espera com o console aberto e para com a VM', async () => {
  const sent: unknown[][] = [];
  let busy = true;
  let stopped = false;
  const run = moveMouse(
    (events) => {
      sent.push(events);
      if (sent.length === 10) stopped = true;
      return Promise.resolve();
    },
    { until: Date.now() + 20_000, busy: () => busy, stopped: () => stopped },
  );
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(sent.length, 0);
  busy = false;
  await run;
  assert.equal(sent.length, 10);
  assert.deepEqual(
    (sent[0] as { type: string; data: { axis: string } }[]).map((e) => e.data.axis),
    ['x', 'y'],
  );
});

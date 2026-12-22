import assert from 'node:assert/strict';
import { test } from 'node:test';

import { randomHex, vncPassword } from '../src/util';

test('senha do VNC e ticket nao dependem do Math.random', (t) => {
  // Com o Math.random fixo, um segredo que saisse dele se repetiria.
  t.mock.method(Math, 'random', () => 0);
  const passwords = new Set(Array.from({ length: 200 }, () => vncPassword()));
  assert.equal(passwords.size, 200);
  for (const p of passwords) assert.match(p, /^[A-HJ-NP-Za-km-z2-9]{8}$/);
  assert.match(randomHex(24), /^[0-9a-f]{48}$/);
  assert.notEqual(randomHex(24), randomHex(24));
});

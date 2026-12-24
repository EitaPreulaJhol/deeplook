import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { qgaExecStatus } from '../src/qga';

test('o fim de um comando que chega depois do prazo não se perde: a repetição o recebe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qga-'));
  const path = join(dir, 'qga.sock');
  let asked = 0;
  // Como o agente: o resultado sai uma vez; depois, o PID nao existe mais.
  const server = net.createServer((socket) => {
    socket.on('error', () => undefined);
    socket.on('data', (raw) => {
      const { id } = JSON.parse(raw.toString()) as { id: number };
      asked += 1;
      const answer =
        asked === 1
          ? { return: { exited: true, exitcode: 0 }, id }
          : { error: { desc: 'PID lld does not exist' }, id };
      setTimeout(() => socket.write(`${JSON.stringify(answer)}\n`), 150);
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  try {
    await assert.rejects(qgaExecStatus(path, 7, 40), /got timeout/);
    assert.deepEqual(await qgaExecStatus(path, 7, 1000), { exited: true, exitcode: 0 });
    // Entregue: outro pedido volta a perguntar ao agente.
    await assert.rejects(qgaExecStatus(path, 7, 1000), /does not exist/);
    assert.equal(asked, 2);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

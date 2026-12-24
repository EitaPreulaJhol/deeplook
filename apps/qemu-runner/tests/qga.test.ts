import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { qgaClose, qgaExecStatus, qgaRequest } from '../src/qga';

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
    qgaClose(path);
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('uma conexão só por VM, e cada resposta vai para o pedido dela', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qga-'));
  const path = join(dir, 'qga.sock');
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.on('error', () => undefined);
    socket.on('data', (raw) => {
      for (const line of raw.toString().trim().split('\n')) {
        const { id, execute } = JSON.parse(line) as { id: number; execute: string };
        if (execute === 'mudo') continue;
        setTimeout(
          () => socket.write(`${JSON.stringify({ return: { execute }, id })}\n`),
          execute === 'lento' ? 80 : 5,
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  try {
    const both = await Promise.all([qgaRequest(path, 'lento'), qgaRequest(path, 'rapido')]);
    assert.deepEqual(both, [{ execute: 'lento' }, { execute: 'rapido' }]);
    assert.equal(connections, 1);
    // Sem agente do outro lado, a conexao cai com o que ficou na fila, e a proxima e nova.
    await assert.rejects(qgaRequest(path, 'mudo', {}, 40), /got timeout/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(await qgaRequest(path, 'rapido'), { execute: 'rapido' });
    assert.equal(connections, 2);
  } finally {
    qgaClose(path);
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

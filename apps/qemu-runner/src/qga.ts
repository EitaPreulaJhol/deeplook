import net from 'node:net';

import { log, reason } from './log';
import { sleep } from './util';

interface QgaResponse {
  id?: number;
  return?: unknown;
  error?: { class?: string; desc?: string };
}

let sequence = 1;

/** Conecta no socket do qemu-guest-agent (QGA). O guest pode ainda nao ter subido o servico. */
async function connect(path: string, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('timeout ao conectar no QEMU guest agent'));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.removeAllListeners('error');
      socket.on('error', (err) => log.warn(`QGA: ${reason(err)}`));
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      socket.destroy();
      // A mensagem e lida pela API (agentProblem): mantenha o texto reconhecivel.
      reject(new Error(`QEMU guest agent is not running (${reason(err)})`));
    });
  });
}

/** Uma chamada QGA completa: conecta, manda um comando, le uma resposta e fecha. */
export async function qgaRequest<T>(
  path: string,
  command: string,
  args?: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<T> {
  const socket = await connect(path, Math.min(5_000, timeoutMs));
  const id = sequence++;
  const payload = JSON.stringify(
    args ? { execute: command, arguments: args, id } : { execute: command, id },
  );
  return new Promise<T>((resolve, reject) => {
    let buffer = '';
    let done = false;
    const timer = setTimeout(() => {
      socket.destroy();
      // O texto "got timeout" e o que a API usa para repetir uma coleta perdida (agentBusy).
      reject(new Error(`VM qga command '${command}' failed - got timeout`));
    }, timeoutMs);

    const finish = (err: Error | null, value?: T) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(value as T);
    };

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const index = buffer.indexOf('\n');
        if (index < 0) return;
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let response: QgaResponse;
        try {
          response = JSON.parse(line) as QgaResponse;
        } catch {
          continue;
        }
        if (response.id !== undefined && response.id !== id) continue;
        if (response.error) {
          finish(new Error(response.error.desc || response.error.class || 'erro do guest agent'));
        } else {
          finish(null, (response.return ?? {}) as T);
        }
        return;
      }
    });
    socket.on('error', (err) => finish(new Error(`QEMU guest agent: ${reason(err)}`)));
    socket.on('close', () => {
      if (buffer.trim()) {
        // Uma resposta sem newline no fim: alguns QGA fecham assim.
        try {
          const response = JSON.parse(buffer.trim()) as QgaResponse;
          if (response.error) finish(new Error(response.error.desc || 'erro do guest agent'));
          else finish(null, (response.return ?? {}) as T);
          return;
        } catch {
          /* cai no erro abaixo */
        }
      }
      finish(new Error('QEMU guest agent fechou a conexao'));
    });
    socket.write(`${payload}\n`);
  });
}

/** Quanto a mais se espera uma resposta que ja passou do prazo de quem a pediu. */
const LATE_MS = 60_000;
const late = new Map<string, Promise<unknown>>();

/**
 * O guest-exec-status entrega o fim de um comando uma vez so, e depois o esquece. Com a VM ocupada, a
 * resposta passa do prazo: ela fica guardada aqui para a repeticao do pedido, em vez de se perder.
 */
export async function qgaExecStatus<T>(path: string, pid: number, timeoutMs: number): Promise<T> {
  const key = `${path}:${pid}`;
  let answer = late.get(key) as Promise<T> | undefined;
  if (!answer) {
    answer = qgaRequest<T>(path, 'guest-exec-status', { pid }, timeoutMs + LATE_MS);
    late.set(key, answer);
    const expire = () => setTimeout(() => late.delete(key), LATE_MS).unref();
    answer.then(expire, expire);
  }
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("VM qga command 'guest-exec-status' failed - got timeout")),
      timeoutMs,
    );
  });
  let waiting = false;
  try {
    return await Promise.race([
      answer,
      expired.catch((err: unknown) => {
        waiting = true;
        throw err;
      }),
    ]);
  } finally {
    clearTimeout(timer);
    // Entregue (ou falhou de vez): o proximo pedido e uma pergunta nova.
    if (!waiting && late.get(key) === answer) late.delete(key);
  }
}

/** Espera o agente responder ao ping (o Windows demora no boot). */
export async function qgaWait(path: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await qgaRequest(path, 'guest-ping', {}, 5_000);
      return true;
    } catch {
      await sleep(1000);
    }
  }
  return false;
}

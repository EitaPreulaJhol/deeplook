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

interface Waiting {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/**
 * A conexao com o agente de uma VM, mantida aberta. Abrir uma por comando perdia respostas: numa VM
 * ocupada, o Windows descarta o que o agente escreve enquanto a porta troca de dono. O agente atende um
 * pedido por vez, e cada resposta traz o numero do pedido.
 */
interface Channel {
  socket: net.Socket;
  waiting: Map<number, Waiting>;
  heardAt: number;
}
const channels = new Map<string, Promise<Channel>>();

async function open(path: string, timeoutMs: number, closed: () => void): Promise<Channel> {
  const socket = await connect(path, timeoutMs);
  const channel: Channel = { socket, waiting: new Map(), heardAt: 0 };
  let buffer = '';
  const answer = (line: string) => {
    let response: QgaResponse;
    try {
      response = JSON.parse(line) as QgaResponse;
    } catch {
      return;
    }
    channel.heardAt = Date.now();
    // Sem numero, so pode ser do pedido mais antigo.
    const id = response.id ?? channel.waiting.keys().next().value;
    const who = id === undefined ? undefined : channel.waiting.get(id);
    if (id === undefined || !who) return;
    channel.waiting.delete(id);
    if (response.error) {
      who.reject(new Error(response.error.desc || response.error.class || 'erro do guest agent'));
    } else who.resolve(response.return ?? {});
  };
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (line) answer(line);
    }
  });
  socket.on('close', () => {
    closed();
    // Uma resposta sem newline no fim: alguns QGA fecham assim.
    if (buffer.trim()) answer(buffer.trim());
    for (const w of channel.waiting.values()) {
      w.reject(new Error('QEMU guest agent fechou a conexao'));
    }
    channel.waiting.clear();
  });
  // A conexao parada nao segura o processo; um pedido em andamento, sim (pelo prazo dele).
  socket.unref();
  return channel;
}

/** Fecha a conexao com o agente (a VM vai sair). */
export function qgaClose(path: string): void {
  const channel = channels.get(path);
  channels.delete(path);
  void channel?.then(
    (c) => c.socket.destroy(),
    () => undefined,
  );
}

/** Manda um comando ao agente e espera a resposta dele. */
export async function qgaRequest<T>(
  path: string,
  command: string,
  args?: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<T> {
  let opening = channels.get(path);
  if (!opening) {
    const forget = () => {
      if (channels.get(path) === mine) channels.delete(path);
    };
    const mine = open(path, Math.min(5_000, timeoutMs), forget);
    mine.catch(forget);
    channels.set(path, mine);
    opening = mine;
  }
  const channel = await opening;
  const id = sequence++;
  const sentAt = Date.now();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      channel.waiting.delete(id);
      // Nada veio desde o pedido, e ninguem mais espera: o agente nao esta la (a VM ligando). Fechar
      // descarta o que ficou na fila, que senao rodaria todo de uma vez quando ele subisse.
      if (channel.heardAt <= sentAt && channel.waiting.size === 0) {
        if (channels.get(path) === opening) channels.delete(path);
        channel.socket.destroy();
      }
      // O texto "got timeout" e o que a API usa para repetir uma coleta perdida (agentBusy).
      reject(new Error(`VM qga command '${command}' failed - got timeout`));
    }, timeoutMs);
    channel.waiting.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value as T);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    channel.socket.write(
      `${JSON.stringify(args ? { execute: command, arguments: args, id } : { execute: command, id })}\n`,
    );
  });
}

/** Quanto a mais se espera uma resposta que ja passou do prazo de quem a pediu. */
const LATE_MS = 5 * 60_000;
const late = new Map<string, Promise<unknown>>();

/** Um comando novo: o sistema pode ter reaproveitado o PID de um cuja resposta ninguem buscou. */
export const qgaStarted = (path: string, pid: number): boolean => late.delete(`${path}:${pid}`);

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
    const mine = answer;
    const drop = () => {
      if (late.get(key) === mine) late.delete(key);
    };
    const expire = () => setTimeout(drop, LATE_MS).unref();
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

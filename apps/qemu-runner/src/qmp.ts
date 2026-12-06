import { EventEmitter } from 'node:events';
import net from 'node:net';

import { log, reason } from './log';
import { sleep } from './util';

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface QmpMessage {
  id?: number;
  event?: string;
  data?: unknown;
  return?: unknown;
  error?: { class?: string; desc?: string };
  QMP?: Record<string, unknown>;
}

/**
 * Cliente QMP (QEMU Machine Protocol) em socket Unix. Uma conexao por VM, comandos serializados
 * pelo id do protocolo. Eventos (SHUTDOWN, RESET...) sao repassados para quem ouve o EventEmitter.
 */
export class QmpClient extends EventEmitter {
  private socket: net.Socket | null = null;
  private buffer = '';
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private ready = false;
  private closed = false;

  static async connect(path: string, timeoutMs = 30_000): Promise<QmpClient> {
    const deadline = Date.now() + timeoutMs;
    let last: unknown = null;
    while (Date.now() < deadline) {
      const client = new QmpClient();
      try {
        await client.open(path, Math.min(5_000, deadline - Date.now()));
        await client.execute('qmp_capabilities', undefined, 5_000);
        return client;
      } catch (err) {
        last = err;
        client.destroy();
        await sleep(250);
      }
    }
    throw new Error(`QMP nao respondeu em ${path}: ${reason(last)}`);
  }

  private open(path: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ path });
      this.socket = socket;
      const timer = setTimeout(() => {
        reject(new Error('timeout ao conectar no QMP'));
        socket.destroy();
      }, timeoutMs);
      let greeted = false;

      const onError = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      socket.once('error', onError);
      socket.on('data', (chunk) => this.onData(chunk));
      socket.on('close', () => {
        this.closed = true;
        for (const [, pending] of this.pending) {
          clearTimeout(pending.timer);
          pending.reject(new Error('QMP desconectou'));
        }
        this.pending.clear();
        this.emit('close');
      });

      this.once('greeting', () => {
        greeted = true;
        socket.off('error', onError);
        socket.on('error', (err) => log.warn(`QMP: ${reason(err)}`));
        clearTimeout(timer);
        resolve();
      });

      // Se o QEMU fechar antes do greeting, o close rejeita via error/close.
      socket.once('close', () => {
        if (!greeted) {
          clearTimeout(timer);
          reject(new Error('QMP fechou antes do greeting'));
        }
      });
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    for (;;) {
      const index = this.buffer.indexOf('\n');
      if (index < 0) return;
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message: QmpMessage;
      try {
        message = JSON.parse(line) as QmpMessage;
      } catch {
        log.warn(`QMP: linha ilegivel: ${line.slice(0, 200)}`);
        continue;
      }
      this.onMessage(message);
    }
  }

  private onMessage(message: QmpMessage): void {
    if (message.QMP) {
      this.ready = true;
      this.emit('greeting');
      return;
    }
    if (message.event) {
      this.emit('event', message.event, message.data);
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(new Error(message.error.desc || message.error.class || 'erro do QMP'));
    } else {
      pending.resolve(message.return ?? {});
    }
  }

  async execute<T>(
    command: string,
    args?: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<T> {
    if (this.closed || !this.socket) throw new Error('QMP desconectado');
    if (!this.ready && command !== 'qmp_capabilities') {
      throw new Error('QMP ainda nao esta pronto');
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`QMP ${command} nao respondeu em ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      const payload = JSON.stringify(
        args ? { execute: command, arguments: args, id } : { execute: command, id },
      );
      this.socket?.write(`${payload}\n`);
    });
  }

  /** Espera o QMP ficar pronto (o handshake roda em segundo plano no greeting). */
  async waitReady(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.ready && Date.now() < deadline) await sleep(50);
    if (!this.ready) throw new Error('QMP nao completou o handshake');
  }

  destroy(): void {
    this.closed = true;
    try {
      this.socket?.destroy();
    } catch {
      /* noop */
    }
    this.socket = null;
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error('QMP encerrado'));
    }
    this.pending.clear();
  }
}

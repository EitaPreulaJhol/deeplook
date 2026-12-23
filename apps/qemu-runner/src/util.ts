import { createHash, randomBytes, randomInt } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function randomHex(bytes = 8): string {
  return randomBytes(bytes).toString('hex');
}

/** Senha do VNC, do gerador criptografico: o VNC do QEMU aceita ate 8 caracteres. */
export function vncPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < 8; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
}

/** UUID v4 sem depender de modulo. */
export function randomUuid(): string {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

/** JSON atomico: grava no .tmp e renomeia (um leitor nunca ve o arquivo pela metade). */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(tmp, path);
}

export async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** Nome de arquivo seguro, mantendo a extensao. */
export function safeName(name: string): string {
  const base = basename(name)
    .replace(/[^\w.\- ]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return base || 'arquivo.bin';
}

/** Cria um stream de escrita garantindo a pasta. */
export async function createFile(path: string): Promise<ReturnType<typeof createWriteStream>> {
  await ensureDir(dirname(path));
  return createWriteStream(path, { flags: 'w' });
}

export async function removeFile(path: string): Promise<void> {
  await rm(path, { force: true, recursive: true }).catch(() => undefined);
}

/** MAC de unicast, com OUI configuravel (nunca 52:54:00, o padrao do QEMU). */
export function randomMac(prefix: string): string {
  const parts = prefix
    .split(':')
    .map((p) => Number.parseInt(p, 16))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 255);
  const head = parts.length === 3 ? parts : [0x3c, 0x7c, 0x3f];
  const tail = [...randomBytes(3)];
  return [...head, ...tail].map((n) => n.toString(16).padStart(2, '0').toUpperCase()).join(':');
}

/** O primeiro endereco IPv4 da rede do container (para o status do no). */
export function localAddress(): string | null {
  // Sem dependencia: le /proc/net/fib_trie seria fragil; o hostname resolve pelo Docker.
  return null;
}

/** Junta argumentos opcionais sem deixar strings vazias. */
export function compact(args: (string | null | undefined | false)[]): string[] {
  return args.filter((a): a is string => typeof a === 'string' && a.length > 0);
}

export function joinIf(base: string, ...parts: string[]): string {
  return join(base, ...parts);
}

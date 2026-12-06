/* Log simples: o runner nao tem o Fastify da API. */
export const log = {
  info(message: string): void {
    console.log(`[qemu-runner] ${message}`);
  },
  warn(message: string): void {
    console.warn(`[qemu-runner] ${message}`);
  },
  error(message: string, err?: unknown): void {
    const detail =
      err instanceof Error ? `: ${err.stack ?? err.message}` : err ? `: ${String(err)}` : '';
    console.error(`[qemu-runner] ${message}${detail}`);
  },
};

export function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

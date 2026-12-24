import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ppmToPng } from './png';
import { removeFile } from './util';

/**
 * A gravacao da tela de uma VM: um PNG a cada mudanca, no maximo um por intervalo. Nao e video: numa
 * analise a tela quase sempre esta parada, e cada quadro fica nitido para ler. Ao encher, metade dos
 * quadros sai e o intervalo dobra, entao a gravacao sempre cobre a execucao inteira.
 */
export interface Frame {
  /** Hora do host, em ms: tambem e o nome do arquivo. */
  at: number;
  size: number;
}

export class Recorder {
  readonly frames: Frame[] = [];
  private last = '';
  private busy = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly dir: string,
    /** A tela agora, em PPM. */
    private readonly grab: () => Promise<Buffer>,
    private readonly limits: { everyMs: number; frames: number; bytes: number },
  ) {}

  file(at: number): string {
    return join(this.dir, `${at}.png`);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.limits.everyMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Um quadro, se a tela mudou. Uma falha (VM desligando) so perde o quadro. */
  async tick(now = Date.now()): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const ppm = await this.grab();
      const hash = createHash('sha1').update(ppm).digest('hex');
      if (hash === this.last) return;
      const png = ppmToPng(ppm);
      await mkdir(this.dir, { recursive: true });
      await writeFile(this.file(now), png);
      this.last = hash;
      this.frames.push({ at: now, size: png.length });
      await this.thin();
    } catch {
      /* a proxima tenta de novo */
    } finally {
      this.busy = false;
    }
  }

  private async thin(): Promise<void> {
    const bytes = this.frames.reduce((sum, f) => sum + f.size, 0);
    if (this.frames.length <= this.limits.frames && bytes <= this.limits.bytes) return;
    // O primeiro e o ultimo ficam.
    const keep = this.frames.filter((_, i) => i % 2 === 0 || i === this.frames.length - 1);
    const gone = this.frames.filter((f) => !keep.includes(f));
    this.frames.splice(0, this.frames.length, ...keep);
    for (const f of gone) await removeFile(this.file(f.at));
    this.limits.everyMs *= 2;
    if (this.timer) {
      this.stop();
      this.start();
    }
  }
}

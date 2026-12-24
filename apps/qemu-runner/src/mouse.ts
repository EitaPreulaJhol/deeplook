import { randomInt } from 'node:crypto';

import { log, reason } from './log';
import { sleep } from './util';

/**
 * O "usuario" que mexe no mouse da VM. Muita amostra so age depois de ver o cursor andar ou contar
 * cliques. Os movimentos entram pelo tablet USB do QEMU (QMP input-send-event): para o Windows, sao de
 * um dispositivo, e nao ha processo nenhum na VM fazendo isso. Os botoes dos programas quem aperta e o
 * ajudante da API (lib/sandbox-interact.ts), que enxerga as janelas.
 */

export interface Point {
  x: number;
  y: number;
}

/** O tablet USB usa 0..32767 nos dois eixos, qualquer que seja a resolucao. */
export const AXIS_MAX = 32767;

/**
 * Um movimento de mao: curva (Bezier) em vez de reta, devagar no comeco e no fim, com um leve tremor.
 */
export function humanPath(from: Point, to: Point, steps: number, rnd = Math.random): Point[] {
  const clamp = (v: number) => Math.max(0, Math.min(AXIS_MAX, Math.round(v)));
  const bend = (rnd() - 0.5) * 0.35;
  const control = {
    x: (from.x + to.x) / 2 - (to.y - from.y) * bend,
    y: (from.y + to.y) / 2 + (to.x - from.x) * bend,
  };
  return Array.from({ length: steps }, (_, i) => {
    const linear = (i + 1) / steps;
    const t = linear * linear * (3 - 2 * linear);
    const jitter = i === steps - 1 ? 0 : 40;
    const at = (a: number, c: number, b: number) =>
      clamp((1 - t) ** 2 * a + 2 * (1 - t) * t * c + t ** 2 * b + (rnd() - 0.5) * jitter);
    return { x: at(from.x, control.x, to.x), y: at(from.y, control.y, to.y) };
  });
}

type Send = (events: unknown[]) => Promise<unknown>;

const move = (p: Point) => [
  { type: 'abs', data: { axis: 'x', value: p.x } },
  { type: 'abs', data: { axis: 'y', value: p.y } },
];
const button = (down: boolean) => [{ type: 'btn', data: { button: 'left', down } }];

/**
 * Mexe no mouse ate `until`, com pausas de gente. `busy` diz se um analista esta no console: ai o
 * mouse e dele. O clique cai na borda direita da area de trabalho, onde nao ha icone nem janela
 * centralizada. Para sozinho se a VM sair.
 */
export async function moveMouse(
  send: Send,
  limits: { readonly until: number; busy: () => boolean; stopped: () => boolean },
): Promise<void> {
  // `until` e relido a cada volta: um pedido novo pode encurtar ou esticar o prazo.
  const { busy, stopped } = limits;
  let at: Point = { x: AXIS_MAX / 2, y: AXIS_MAX / 2 };
  for (let turn = 1; Date.now() < limits.until && !stopped(); turn++) {
    if (!busy()) {
      const click = turn % 4 === 0;
      const to = click
        ? { x: Math.round(AXIS_MAX * 0.97), y: randomInt(11500, 19500) }
        : { x: randomInt(2500, 30000), y: randomInt(2500, 28000) };
      try {
        for (const p of humanPath(at, to, randomInt(18, 42))) {
          if (busy() || stopped()) break;
          await send(move(p));
          await sleep(randomInt(8, 26));
        }
        at = to;
        if (click && !busy()) {
          await send(button(true));
          await sleep(randomInt(50, 130));
          await send(button(false));
        }
      } catch (err) {
        if (!stopped()) log.warn(`mouse simulado parou: ${reason(err)}`);
        return;
      }
    }
    await sleep(randomInt(900, 4500));
  }
}

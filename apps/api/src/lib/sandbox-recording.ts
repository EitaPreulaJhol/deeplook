import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';

import { env } from '../env';
import { Prisma } from '../generated/prisma/client';
import { log, reason } from './log';
import { prisma } from './prisma';
import { s3 } from './s3';
import { control, controlRaw } from './sandbox-control';

/**
 * A gravacao da tela de um ambiente (apps/qemu-runner/src/recorder.ts): o runner guarda um PNG a cada
 * mudanca, e aqui, antes de a VM ser destruida, os quadros vao num objeto so do MinIO. O indice (hora
 * e posicao de cada um) fica na sessao; a tela pede os quadros um a um.
 */
export interface RecordedFrame {
  /** Hora no relogio da API (ms). */
  at: number;
  offset: number;
  size: number;
}

/** Junta os quadros do runner e guarda. Nunca lanca: sem gravacao, os prints continuam. */
export async function storeRecording(
  sessionId: string,
  entryId: string,
  node: string,
  vmid: number,
): Promise<number> {
  try {
    const base = `/nodes/${node}/qemu/${vmid}/recording`;
    const list = await control<{ now: number; frames: { at: number }[] }>(base);
    const skew = Date.now() - list.now;
    const parts: Buffer[] = [];
    const frames: RecordedFrame[] = [];
    let offset = 0;
    for (const { at } of list.frames) {
      const res = await controlRaw(`${base}/${at}`);
      if (res.status !== 200) continue;
      parts.push(res.body);
      frames.push({ at: at + skew, offset, size: res.body.length });
      offset += res.body.length;
    }
    if (!frames.length) return 0;
    const key = `sandbox/${entryId}/${sessionId}/gravacao.bin`;
    await s3.send(
      new PutObjectCommand({
        Bucket: env.S3_BUCKET,
        Key: key,
        Body: Buffer.concat(parts),
        ContentType: 'application/octet-stream',
      }),
    );
    await prisma.sandboxSession.update({
      where: { id: sessionId },
      data: { recordingKey: key, recording: frames as unknown as Prisma.InputJsonValue },
    });
    return frames.length;
  } catch (err) {
    log.warn(`[sandbox] gravação do ambiente ${sessionId} não guardada: ${reason(err)}`);
    return 0;
  }
}

/** Um quadro, pela posicao no indice. */
export async function recordedFrame(sessionId: string, index: number): Promise<Buffer | null> {
  const row = await prisma.sandboxSession.findUnique({
    where: { id: sessionId },
    select: { recordingKey: true, recording: true },
  });
  const frame = ((row?.recording ?? []) as unknown as RecordedFrame[])[index];
  if (!row?.recordingKey || !frame) return null;
  const obj = await s3
    .send(
      new GetObjectCommand({
        Bucket: env.S3_BUCKET,
        Key: row.recordingKey,
        Range: `bytes=${frame.offset}-${frame.offset + frame.size - 1}`,
      }),
    )
    .catch(() => null);
  return obj?.Body ? Buffer.from(await obj.Body.transformToByteArray()) : null;
}

/** As gravacoes de uma amostra (a lixeira apaga junto). */
export async function recordingKeysOf(entryId: string): Promise<string[]> {
  const rows = await prisma.sandboxSession.findMany({
    where: { entryId, recordingKey: { not: null } },
    select: { recordingKey: true },
  });
  return rows.map((r) => r.recordingKey!);
}

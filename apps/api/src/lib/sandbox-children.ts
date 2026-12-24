import type { FastifyBaseLogger } from 'fastify';

import { createFileEntry } from './entry-create';
import { log } from './log';
import { prisma } from './prisma';

/** Amostras filhas do sandbox: o que a amostra gravou (sandbox-dropped) ou baixou (network-events). */

let entryLog = log as unknown as FastifyBaseLogger;
export function setChildLogger(logger: FastifyBaseLogger): void {
  entryLog = logger;
}

export interface SampleRef {
  id: string;
  title: string;
  ownerId: string;
  sha256: string | null;
}

/** A filha com este conteudo; a de outra execucao serve, e ai o conteudo nem e lido. */
export async function sandboxChild(
  sample: SampleRef,
  file: { sha256: string; name: string; title: string; description: string },
  read: () => Promise<Buffer>,
): Promise<string> {
  const known = await prisma.entry.findFirst({
    where: { parentEntryId: sample.id, sha256: file.sha256, deletedAt: null },
    select: { id: true },
  });
  if (known) return known.id;
  const { entry } = await createFileEntry(
    { log: entryLog },
    sample.ownerId,
    {
      buffer: await read(),
      filename: file.name,
      mimetype: 'application/octet-stream',
      title: file.title,
      description: file.description,
      tags: [],
      parentEntryId: sample.id,
      autoSandbox: false,
    },
    { remaining: null },
    1,
  );
  return entry.id;
}

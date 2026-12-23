-- Arquivos que a amostra gravou na VM, recuperados como amostras filhas.
ALTER TABLE "SandboxSession" ADD COLUMN "droppedFilesAt" TIMESTAMP(3);

CREATE TABLE "SandboxDroppedFile" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "image" TEXT,
    "size" BIGINT,
    "sha256" TEXT,
    "childEntryId" TEXT,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SandboxDroppedFile_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SandboxDroppedFile_sessionId_path_key" ON "SandboxDroppedFile"("sessionId", "path");

ALTER TABLE "SandboxDroppedFile" ADD CONSTRAINT "SandboxDroppedFile_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "SandboxSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Chamadas de API da amostra (monitor carregado no processo dela).
ALTER TABLE "SandboxSession" ADD COLUMN "apiMonitor" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "SandboxSession" ADD COLUMN "apiOffsets" JSONB;

CREATE TABLE "SandboxApiCall" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "pid" INTEGER NOT NULL,
    "image" TEXT,
    "api" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "args" JSONB NOT NULL,
    "result" TEXT,
    "fromMemory" BOOLEAN NOT NULL DEFAULT false,
    "time" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "SandboxApiCall_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SandboxApiCall_sessionId_key_key" ON "SandboxApiCall"("sessionId", "key");
CREATE INDEX "SandboxApiCall_sessionId_time_idx" ON "SandboxApiCall"("sessionId", "time");
ALTER TABLE "SandboxApiCall" ADD CONSTRAINT "SandboxApiCall_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "SandboxSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

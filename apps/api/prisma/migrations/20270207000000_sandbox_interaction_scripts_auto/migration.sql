-- Usuario simulado, scripts como rodaram, reinicio do Windows e sandbox automatico no envio.
ALTER TABLE "SandboxSession" ADD COLUMN "interact" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "SandboxSession" ADD COLUMN "clicks" JSONB;
ALTER TABLE "SandboxSession" ADD COLUMN "scriptsAt" TIMESTAMP(3);
ALTER TABLE "SandboxSession" ADD COLUMN "scriptsReadTo" TIMESTAMP(3);
ALTER TABLE "SandboxSession" ADD COLUMN "scriptsError" TEXT;
ALTER TABLE "SandboxSession" ADD COLUMN "reboot" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "SandboxSession" ADD COLUMN "rebootDueAt" TIMESTAMP(3);
ALTER TABLE "SandboxSession" ADD COLUMN "rebootStatus" TEXT;
ALTER TABLE "SandboxSession" ADD COLUMN "rebootAt" TIMESTAMP(3);
ALTER TABLE "SandboxSession" ADD COLUMN "rebootBoot" TEXT;
ALTER TABLE "SandboxSession" ADD COLUMN "auto" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "SandboxMemoryDump" ADD COLUMN "trigger" TEXT;

CREATE TABLE "SandboxScript" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "time" TIMESTAMP(3) NOT NULL,
    "pid" INTEGER,
    "app" TEXT,
    "name" TEXT,
    "sha256" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "truncated" BOOLEAN NOT NULL DEFAULT false,
    "text" TEXT,
    "analysis" JSONB,
    "childEntryId" TEXT,

    CONSTRAINT "SandboxScript_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SandboxScript_sessionId_sha256_key" ON "SandboxScript"("sessionId", "sha256");
ALTER TABLE "SandboxScript" ADD CONSTRAINT "SandboxScript_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "SandboxSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "SandboxAutoJob" (
    "id" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reason" TEXT,
    "sessionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "SandboxAutoJob_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SandboxAutoJob_entryId_key" ON "SandboxAutoJob"("entryId");
CREATE INDEX "SandboxAutoJob_status_createdAt_idx" ON "SandboxAutoJob"("status", "createdAt");
ALTER TABLE "SandboxAutoJob" ADD CONSTRAINT "SandboxAutoJob_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "Entry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

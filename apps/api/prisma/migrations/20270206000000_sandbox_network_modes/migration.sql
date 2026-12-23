-- Modos de rede do sandbox (isolada, internet simulada, internet real) e o que o gateway registrou.
ALTER TABLE "SandboxSession" ADD COLUMN "network" TEXT NOT NULL DEFAULT 'isolated';
ALTER TABLE "SandboxSession" ADD COLUMN "tlsInspect" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "SandboxSession" ADD COLUMN "tlsCaAt" TIMESTAMP(3);
ALTER TABLE "SandboxSession" ADD COLUMN "tlsCaError" TEXT;
ALTER TABLE "SandboxSession" ADD COLUMN "networkOffset" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "SandboxSession" ADD COLUMN "tlsKeysKey" TEXT;

CREATE TABLE "SandboxNetworkEvent" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "time" TIMESTAMP(3) NOT NULL,
    "kind" TEXT NOT NULL,
    "proto" TEXT,
    "dst" TEXT,
    "dstPort" INTEGER,
    "host" TEXT,
    "tls" BOOLEAN NOT NULL DEFAULT false,
    "simulated" BOOLEAN NOT NULL DEFAULT false,
    "data" JSONB NOT NULL,

    CONSTRAINT "SandboxNetworkEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SandboxNetworkEvent_sessionId_seq_key" ON "SandboxNetworkEvent"("sessionId", "seq");
CREATE INDEX "SandboxNetworkEvent_sessionId_kind_idx" ON "SandboxNetworkEvent"("sessionId", "kind");

ALTER TABLE "SandboxNetworkEvent" ADD CONSTRAINT "SandboxNetworkEvent_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "SandboxSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

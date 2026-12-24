-- O sistema da VM: windows (sempre foi) ou linux.
ALTER TABLE "SandboxSession" ADD COLUMN "os" TEXT NOT NULL DEFAULT 'windows';

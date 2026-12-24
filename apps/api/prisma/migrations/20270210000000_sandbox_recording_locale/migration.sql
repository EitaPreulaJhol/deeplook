-- Idioma e navegador da VM, gravacao da tela e arquivo enviado ao ambiente aberto.
ALTER TABLE "SandboxSession" ADD COLUMN "locale" TEXT,
ADD COLUMN "browser" TEXT,
ADD COLUMN "recordingKey" TEXT,
ADD COLUMN "recording" JSONB;
ALTER TYPE "EntryEventType" ADD VALUE 'SANDBOX_FILE_SENT';

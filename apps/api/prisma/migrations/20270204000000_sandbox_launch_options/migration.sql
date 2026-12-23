-- Argumentos da amostra e funcao exportada da DLL na execucao automatica.
ALTER TABLE "SandboxSession" ADD COLUMN "autoRunArgs" TEXT;
ALTER TABLE "SandboxSession" ADD COLUMN "autoRunExport" TEXT;

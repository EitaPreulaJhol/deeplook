-- A fila automatica roda a amostra em mais de um template do Windows: um trabalho por perfil.
ALTER TABLE "SandboxAutoJob" ADD COLUMN "profile" TEXT NOT NULL DEFAULT '';
DROP INDEX "SandboxAutoJob_entryId_key";
CREATE UNIQUE INDEX "SandboxAutoJob_entryId_profile_key" ON "SandboxAutoJob"("entryId", "profile");

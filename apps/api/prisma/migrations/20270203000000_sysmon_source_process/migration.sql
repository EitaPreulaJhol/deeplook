-- Thread remota (8) e acesso a processo (10) guardam o processo de origem noutros campos: a coluna
-- ficava vazia, e o evento nunca contava como da amostra (lib/sample-tree.ts). Preenche os guardados.
UPDATE "SandboxSysmonEvent"
SET "processGuid" = COALESCE("data"->>'SourceProcessGuid', "data"->>'SourceProcessGUID'),
    "image" = COALESCE("image", "data"->>'SourceImage')
WHERE "eventId" IN (8, 10) AND "processGuid" IS NULL;

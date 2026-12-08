# Desenvolvimento e testes

Estrutura do projeto, desenvolvimento local, qualidade de código, testes e smoke test.

[← Voltar ao README](../README.pt-BR.md)

## Estrutura do projeto

```
deeplook/
├─ docker-compose.yml
├─ .env.example
├─ README.md          # English (principal)
├─ README.pt-BR.md    # Português (pt-BR)
├─ LICENSE            # MIT
├─ SECURITY.md        # como relatar uma vulnerabilidade
├─ RELEASE.txt        # versão e commit, preenchidos pelo git archive no pacote de implantação
├─ .github/           # CI (ci.yml), varredura de CVE das imagens (security-scan.yml), releases
│                     # (release.yml), Dependabot e as capturas de tela do README
├─ apps/
│  ├─ api/            # Fastify + Prisma + S3 (MinIO)
│  │  ├─ prisma/      # schema, migrações, seed (configuração em prisma.config.ts)
│  │  ├─ rules/       # pacotes de regras YARA de fábrica
│  │  ├─ tests/       # unitários, fuzzing e integração (Postgres, MinIO e OpenLDAP reais)
│  │  └─ src/         # env, lib, routes (generated/prisma: cliente gerado, fora do git)
│  ├─ capa/           # capa e FLOSS (Python) para a análise de funções, sem rede
│  ├─ ghidra/         # Ghidra headless (Java 25), scripts de exportação e o servidor, sem rede
│  ├─ unpack/         # Detect It Easy e os desempacotadores (um plugin por arquivo em unpackers/)
│  ├─ oletools/       # olevba, MacroRaptor, msodde, oleid e rtfobj; QR code (qr.py, zxing-cpp)
│  ├─ capture/        # navegador isolado que captura a página de um link, e o egress
│  ├─ qemu-runner/    # runner QEMU/KVM: build de QEMU/firmware, overlays, QGA, VNC, screenshot, pcap
│  ├─ netcap/         # captura opcional RouterOS/TZSP: recebe o TZSP do CHR, um pcap por ambiente
│  ├─ suricata/       # Suricata sobre o pcap, com as regras ET Open
│  └─ web/            # React + Vite + @carbon/react
│     ├─ nginx.conf   # servidor do build e proxy de /api (a configuração real)
│     ├─ vitest.config.ts # testes unitários e piso de cobertura
│     └─ src/         # api, auth, components, pages, styles
├─ docs/              # guias (EN: *.md; pt-BR: *.pt-BR.md): implantacao, qemu, template-windows
├─ scripts/           # pacote de implantação (package-deploy.mjs), restore.sh, smoke tests, testes de
│                     # tela e visuais (ui-playwright/, ui-visual/), conferências do CI (check-*.mjs,
│                     # trivy.mjs) e os arquivos do template Windows/QEMU (template-windows/, qemu-template/)
├─ trivy.yaml         # severidade, exceções justificadas e o que reprova o scan de imagens
└─ data/              # volumes (git-ignored): pgdata/, minio/, clamav/, backups/, alerts/
```

---

## Desenvolvimento local (sem Docker)

```bash
# API (Prisma 7: as variáveis vêm do ambiente; o .env não é lido sozinho)
cd apps/api
npm install
export DATABASE_URL=postgresql://deeplook:deeplook@localhost:5432/deeplook
export SESSION_SECRET=troque-por-um-segredo-com-20-caracteres
npx prisma generate         # cliente em src/generated/prisma (rodar após mudar o schema)
npx prisma migrate deploy   # precisa de um Postgres acessível
npx prisma db seed          # cria o admin (ADMIN_EMAIL / ADMIN_PASSWORD)
npm run dev                 # http://localhost:3000

# Web
cd apps/web
npm install
npm run dev                 # http://localhost:5173 (proxy /api -> :3000)
```

**Nova migração:** altere o `schema.prisma` e gere o SQL contra um banco sombra vazio
(`SHADOW_DATABASE_URL`, usado só aqui):

```bash
export SHADOW_DATABASE_URL=postgresql://postgres:pg@localhost:55432/shadow
mkdir prisma/migrations/AAAAMMDDHHMMSS_nome
npx prisma migrate diff --from-migrations prisma/migrations --to-schema prisma/schema.prisma \
  --script > prisma/migrations/AAAAMMDDHHMMSS_nome/migration.sql
npx prisma generate
```

---

## Qualidade de código (lint & format)

Cada app tem **ESLint** (flat config) + **Prettier** configurados:

```bash
# rode dentro de apps/web ou apps/api
npm run lint          # checa (sai com erro se houver problemas)
npm run lint:fix      # corrige automaticamente (ex.: ordem dos imports)
npm run format        # formata com Prettier
npm run format:check  # apenas verifica a formatacao
```

Regras ativas: `typescript-eslint` (recommended), ordenação de imports
(`simple-import-sort`), `react-hooks` (no web) e `eslint-config-prettier`
(desliga regras de estilo que conflitam com o Prettier).

Além disso, o `tsc` roda com **`noUnusedLocals`** e **`noUnusedParameters`** —
ou seja, o `npm run build` **falha** se sobrar variável/import/parâmetro sem uso.

O CSS do Carbon é **seletivo** (o `app.scss` importa só os módulos dos componentes usados):
`node scripts/check-carbon-css.mjs` reprova se um componente importado ficar sem o módulo
correspondente — o CI roda esse passo no job `check`.

---

## Testes

Precisam só do Docker ligado; sobem o que usam e não mexem na stack em execução.

```bash
cd apps/api
npm run test:unit                   # bibliotecas puras, sem banco nem Docker (menos de 1 s)
npm run test:fuzz                   # fuzzing dos parsers, rodada curta (-- --iterations 40000 para a longa)
npm run test:integration            # API contra Postgres, MinIO e OpenLDAP reais
npm run test:integration -- ldap    # só os arquivos com "ldap" no nome
npm run typecheck:tests             # tipos dos testes (o tsx que os roda não checa tipos)
npm run test:images                 # imagens reais: lockfile, web e API sem root, cabeçalhos, captura
npm run test:smoke                  # navegador real contra as imagens do web e da API

cd ../web
npm run test:unit                   # Vitest: lógica pura, hooks e componentes (jsdom)
npm run test:coverage               # o mesmo, com o piso de cobertura do vitest.config.ts

cd ../qemu-runner
npm run test:unit                   # PNG/PPM e helpers puros; QEMU/KVM real é testado à mão
npm run lint

cd ../netcap
npm test                            # caminho opcional RouterOS/TZSP: TZSP, pcap e rotas do serviço

# da raiz do repositório
node scripts/check-playwright-version.mjs   # pacote, imagem e testes na mesma versão do Playwright
node scripts/trivy.mjs image deeplook-api   # CVE numa imagem (o mesmo comando do CI)
node scripts/trivy.mjs sbom deeplook-api sbom/api.cdx.json   # SBOM (CycloneDX) de uma imagem; o CI guarda um por imagem como artefato
```

- **Unitários da API** (`apps/api/tests/unit`, `node:test`): o que não precisa de banco nem de
  MinIO, como CSV, entropia, normalização de indicadores, ZIP (gravador e os dois leitores),
  TLSH, tipo de arquivo, TOTP, CAPTCHA, política de senha, limite de falhas do login e rede
  confiável. Rodam sem Docker; o resto fica com os de integração.
- **Fuzzing dos parsers** (`apps/api/tests/fuzz`): mutação a partir de sementes sobre o que lê
  entrada hostil: a análise estática inteira (PE, ELF, LNK, OLE, PDF, RTF, scripts, imagens de
  disco), o leitor de ZIP, o de e-mail, a limpeza de imagens de evidência, a importação de
  indicadores e o TLSH. Cada caso roda numa thread à parte e reprova por exceção inesperada, por
  passar de 1,5 s (`FUZZ_SLOW_MS`) ou por resultado gigante. O gerador é determinístico
  (`--seed`), o que quebrar é gravado em `tests/fuzz/crashes/` com o comando para repetir, e o
  que já foi corrigido fica em `tests/fuzz/corpus/`, repassado a cada rodada. Usa também os
  executáveis e imagens que os testes de integração geram em `tests/.tmp`, se existirem. Não é
  guiado por cobertura: acha o erro raso em cabeçalhos e tabelas, não o que exige um arquivo
  válido por inteiro.
- **Integração** (`apps/api/tests/integration`): cada arquivo roda num banco novo, com o mesmo app
  da produção (`buildApp()`, em `apps/api/src/app.ts`: todas as rotas, o tratador de erro, o 404, o
  idioma dos erros e a proteção contra pedido de outro site). As imagens
  de disco e os certificados são gerados na hora, em `tests/.tmp`. `--clean` remove os
  containers ao terminar.
  Os executáveis do `pe-analysis` são compilados num Debian (mingw-w64, mcs, upx, osslsigncode)
  com o gabarito do `pefile`, do `dnfile` e do `osslsigncode` (`tests/fixtures/pe/gen.sh`); a
  primeira rodada leva cerca de 40 s a mais, e eles só são refeitos quando as fontes mudam.
- **Teste rápido** (`test:smoke`): com Postgres e MinIO reais, faz o caminho principal (primeiro
  acesso, envio, triagem em massa, usuário comum) e abre as telas. Erro inesperado da API, no
  console ou da CSP reprova. Pega o que a API simulada das telas esconde.
- **Telas** (`scripts/ui-playwright/run-all.sh`, no Windows `run.ps1`): cenários no navegador com a API simulada. Roda
  todos e lista os que falharam.
- **Suíte visual** (`scripts/ui-visual`): compara as telas de layout crítico com capturas
  versionadas. Não olha o comportamento (isso é dos cenários acima), e sim o que a tela
  *parece*: espaço, alinhamento, tabela, tipografia, densidade. 23 telas no desktop (entre elas as
  corrigidas na varredura visual de novembro de 2026), quatro delas também em
  1024 px e seis em 1366x768. Roda na imagem do Playwright, a mesma que gerou as baselines, com
  relógio congelado, sem animação e sem cursor: o resultado não depende da máquina.

```bash
cd apps/web && npm run build        # o dist é o que a suíte serve
sh scripts/ui-visual/run.sh         # compara (no Windows: run.ps1)
sh scripts/ui-visual/run.sh --update-snapshots   # regrava as baselines de propósito
```

  Se uma captura divergir, o `test-results/` traz o `actual`, o `expected` e o `diff`; no CI eles
  sobem como artefato. Mudança de tela intencional atualiza a baseline **no mesmo PR**, e a
  revisão do diff é a revisão da mudança visual.
- **Imagens** (`test:images`): o `web` roda com a configuração **lida do compose** (somente
  leitura, sem capacidades, limites, healthcheck): o teste exercita o que vai para produção.
  Confere os cabeçalhos de segurança no `/`, num asset e numa resposta de erro, o cache, o
  gzip e o 404 de asset que não existe.
- **Web unitário** (Vitest): `api/client.ts`, os módulos de lógica, os hooks e o
  `ErrorBoundary`. O piso de cobertura vale só para os módulos que já têm teste; ao ganhar
  teste, o módulo entra na lista do `vitest.config.ts`.
- **CI** (`.github/workflows`): `ci.yml` roda lint, formatação, build e testes do web, da API e do runner QEMU,
  os testes do capture (com a conferência do Playwright), os do netcap, a integração, os testes das
  imagens (`images`, em todo PR), a suíte visual (`visual`) e o teste rápido com navegador (`smoke`,
  fora de PR); o `audit` barra vulnerabilidade alta. `security-scan.yml` roda toda segunda o
  **Trivy** nas onze imagens do projeto, nas de terceiros do compose e nos Dockerfiles. Reprova em severidade alta ou
  crítica **com correção disponível**; exceção se justifica em `trivy.yaml`.

## Smoke test (com a stack no ar)

Depois de `docker compose up`, entre uma vez como admin para trocar a senha e rode o teste
de ponta a ponta com ela em `SMOKE_ADMIN_PASSWORD`:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/smoke-test.ps1
```

Ele valida: frontend (SPA), health, login do admin, geração de chaves de ativação,
cadastro por chave (usuário e analista), envio de arquivo/link (MinIO),
listagens e busca (inclusive por tag), bloqueios de permissão (403/401),
criação de relatório, atualização de veredito/status e download autenticado.

Para o sandbox (com `SANDBOX_ENABLED=true`), o teste específico abre um ambiente,
acompanha o provisionamento, confere console/screenshot, valida o WebSocket do
console, estende o prazo e descarta a VM:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/smoke-sandbox.ps1
```

Checagem visual (screenshot de uma página autenticada via CDP, sem dependências):

```powershell
node scripts/ui-shot.mjs "http://localhost:8080/entries/<id>" data/ui.png "<cookie dl_session>"
```

Testes visuais sem banco (build do front + API simulada, Playwright em Docker):
screenshots de todas as telas e checagens dos filtros e do fluxo de Minha Conta.

```powershell
cd apps/web; npm run build; cd ../..
powershell -ExecutionPolicy Bypass -File scripts/ui-playwright/run.ps1
```

---

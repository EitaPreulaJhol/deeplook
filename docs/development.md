# Development and tests

Project structure, local development, code quality, tests and smoke test.

[← Back to the README](../README.md)

## Project structure

```
deeplook/
├─ docker-compose.yml
├─ .env.example
├─ README.md          # English (main)
├─ README.pt-BR.md    # Português (pt-BR)
├─ LICENSE            # MIT
├─ SECURITY.md        # how to report a vulnerability
├─ RELEASE.txt        # version and commit, filled in by git archive in the deploy package
├─ .github/           # CI (ci.yml), image CVE scanning (security-scan.yml), releases (release.yml),
│                     # Dependabot and the README screenshots
├─ apps/
│  ├─ api/            # Fastify + Prisma + S3 (MinIO)
│  │  ├─ prisma/      # schema, migrations, seed (configuration in prisma.config.ts)
│  │  ├─ rules/       # built-in YARA rule packs
│  │  ├─ tests/       # unit, fuzzing and integration (real Postgres, MinIO and OpenLDAP)
│  │  └─ src/         # env, lib, routes (generated/prisma: generated client, outside git)
│  ├─ capa/           # capa and FLOSS (Python) for function analysis, no network
│  ├─ ghidra/         # Ghidra headless (Java 25), export scripts and the server, no network
│  ├─ unpack/         # Detect It Easy and the unpackers (one plugin per file in unpackers/)
│  ├─ oletools/       # olevba, MacroRaptor, msodde, oleid and rtfobj; QR code (qr.py, zxing-cpp)
│  ├─ capture/        # isolated browser that captures a link's page, and the egress
│  ├─ qemu-runner/    # QEMU/KVM runner: QEMU/firmware build, overlays, QGA, VNC, screenshot, pcap
│  ├─ netcap/         # optional RouterOS/TZSP capture: receives the CHR's TZSP, one pcap per environment
│  ├─ suricata/       # Suricata over the pcap, with the ET Open rules
│  └─ web/            # React + Vite + @carbon/react
│     ├─ nginx.conf   # build server and /api proxy (the real configuration)
│     ├─ vitest.config.ts # unit tests and coverage floor
│     └─ src/         # api, auth, components, pages, styles
├─ docs/              # guides (English: *.md; pt-BR: *.pt-BR.md): implantacao, qemu, template-windows
├─ scripts/           # deploy package (package-deploy.mjs), restore.sh, smoke tests, screen and
│                     # visual tests (ui-playwright/, ui-visual/), CI checks (check-*.mjs, trivy.mjs)
│                     # and the Windows/QEMU template files (template-windows/, qemu-template/)
├─ trivy.yaml         # severity, justified exceptions and what fails the image scan
└─ data/              # volumes (git-ignored): pgdata/, minio/, clamav/, backups/, alerts/
```

---

## Local development (without Docker)

```bash
# API (Prisma 7: variables come from the environment; .env is not read automatically)
cd apps/api
npm install
export DATABASE_URL=postgresql://deeplook:deeplook@localhost:5432/deeplook
export SESSION_SECRET=change-to-a-secret-with-20-chars
npx prisma generate         # client in src/generated/prisma (run after changing the schema)
npx prisma migrate deploy   # needs a reachable Postgres
npx prisma db seed          # creates the admin (ADMIN_EMAIL / ADMIN_PASSWORD)
npm run dev                 # http://localhost:3000

# Web
cd apps/web
npm install
npm run dev                 # http://localhost:5173 (proxy /api -> :3000)
```

**New migration:** change `schema.prisma` and generate the SQL against an empty shadow database
(`SHADOW_DATABASE_URL`, used only here):

```bash
export SHADOW_DATABASE_URL=postgresql://postgres:pg@localhost:55432/shadow
mkdir prisma/migrations/AAAAMMDDHHMMSS_nome
npx prisma migrate diff --from-migrations prisma/migrations --to-schema prisma/schema.prisma \
  --script > prisma/migrations/AAAAMMDDHHMMSS_nome/migration.sql
npx prisma generate
```

---

## Code quality (lint & format)

Each app has **ESLint** (flat config) + **Prettier** configured:

```bash
# run inside apps/web or apps/api
npm run lint          # checks (exits with error if there are problems)
npm run lint:fix      # fixes automatically (e.g. import order)
npm run format        # formats with Prettier
npm run format:check  # only checks the formatting
```

Active rules: `typescript-eslint` (recommended), import ordering
(`simple-import-sort`), `react-hooks` (in web) and `eslint-config-prettier`
(turns off style rules that conflict with Prettier).

In addition, `tsc` runs with **`noUnusedLocals`** and **`noUnusedParameters`** —
that is, `npm run build` **fails** if an unused variable/import/parameter is left over.

Carbon's CSS is **selective** (`app.scss` imports only the modules of the components in use):
`node scripts/check-carbon-css.mjs` fails if an imported component is left without its
corresponding module — CI runs this step in the `check` job.

---

## Tests

They only need Docker running; they bring up what they use and do not touch the running stack.

```bash
cd apps/api
npm run test:unit                   # pure libraries, no database or Docker (under 1 s)
npm run test:fuzz                   # parser fuzzing, short round (-- --iterations 40000 for the long one)
npm run test:integration            # API against real Postgres, MinIO and OpenLDAP
npm run test:integration -- ldap    # only the files with "ldap" in the name
npm run typecheck:tests             # test types (the tsx that runs them does not check types)
npm run test:images                 # real images: lockfile, web and API non-root, headers, capture
npm run test:smoke                  # real browser against the web and API images

cd ../web
npm run test:unit                   # Vitest: pure logic, hooks and components (jsdom)
npm run test:coverage               # the same, with the coverage floor from vitest.config.ts

cd ../qemu-runner
npm run test:unit                   # PNG/PPM and pure helpers; real QEMU/KVM is tested manually
npm run lint

cd ../netcap
npm test                            # optional RouterOS/TZSP path: TZSP decoding, pcap writing and routes

# from the repository root
node scripts/check-playwright-version.mjs   # package, image and tests on the same Playwright version
node scripts/trivy.mjs image deeplook-api   # CVE in an image (the same command as CI)
node scripts/trivy.mjs sbom deeplook-api sbom/api.cdx.json   # SBOM (CycloneDX) of an image; CI keeps one per image as an artifact
```

- **API unit tests** (`apps/api/tests/unit`, `node:test`): what needs neither the database nor MinIO,
  such as CSV, entropy, indicator normalization, ZIP (the writer and both readers), TLSH, file type,
  TOTP, CAPTCHA, password policy, the login failure limit and the trusted network. They run without
  Docker; the rest stays with the integration tests.
- **Parser fuzzing** (`apps/api/tests/fuzz`): mutation from seeds over what reads hostile input: the
  whole static analysis (PE, ELF, LNK, OLE, PDF, RTF, scripts, disk images), the ZIP reader, the e-mail
  reader, evidence image cleaning, indicator import and TLSH. Each case runs in a separate thread and
  fails on an unexpected exception, on taking more than 1.5 s (`FUZZ_SLOW_MS`) or on a huge result. The
  generator is deterministic (`--seed`), whatever breaks is saved in `tests/fuzz/crashes/` with the
  command to repeat it, and what has been fixed stays in `tests/fuzz/corpus/`, replayed on every round.
  It also uses the executables and images the integration tests generate in `tests/.tmp`, if present.
  It is not coverage-guided: it finds the shallow error in headers and tables, not the one that needs a
  wholly valid file.
- **Integration** (`apps/api/tests/integration`): each file runs on a new database, with the same app
  as production (`buildApp()`, in `apps/api/src/app.ts`: every route, the error handler, the 404,
  the error language and the cross-site request guard). The disk images
  and the certificates are generated on the spot, in `tests/.tmp`. `--clean` removes the
  containers when finished.
  The `pe-analysis` executables are compiled on Debian (mingw-w64, mcs, upx, osslsigncode)
  with the reference output of `pefile`, `dnfile` and `osslsigncode` (`tests/fixtures/pe/gen.sh`); the
  first run takes about 40 s longer, and they are only rebuilt when the sources change.
- **Quick test** (`test:smoke`): with real Postgres and MinIO, it runs the main path (first access,
  upload, bulk triage, regular user) and opens the screens. An unexpected API, console or CSP error fails it. It catches what the
  mocked API of the screens hides.
- **Screens** (`scripts/ui-playwright/run-all.sh`, on Windows `run.ps1`): browser scenarios with the mocked API. Runs
  all of them and lists the ones that failed.
- **Visual suite** (`scripts/ui-visual`): compares the critical-layout screens with versioned
  screenshots. It does not check behavior (that belongs to the scenarios above), but what the screen
  *looks like*: spacing, alignment, table, typography, density. 23 screens on desktop (among them
  the ones fixed in the November 2026 visual sweep), four of them also at 1024 px
  and six at 1366x768. It runs in the Playwright image, the same one that generated the baselines, with a
  frozen clock, no animation and no cursor: the result does not depend on the machine.

```bash
cd apps/web && npm run build        # the dist is what the suite serves
sh scripts/ui-visual/run.sh         # compares (on Windows: run.ps1)
sh scripts/ui-visual/run.sh --update-snapshots   # rewrites the baselines on purpose
```

  If a screenshot diverges, `test-results/` holds the `actual`, the `expected` and the `diff`; in CI they
  are uploaded as an artifact. An intentional screen change updates the baseline **in the same PR**, and the
  review of the diff is the review of the visual change.
- **Images** (`test:images`): `web` runs with the configuration **read from compose** (read-only, no
  capabilities, limits, healthcheck): the test exercises what goes to production.
  It checks the security headers on `/`, on an asset and on an error response, the cache, the
  gzip and the 404 for a missing asset.
- **Web unit** (Vitest): `api/client.ts`, the logic modules, the hooks and the
  `ErrorBoundary`. The coverage floor only applies to modules that already have tests; when a module gains
  a test, it joins the list in `vitest.config.ts`.
- **CI** (`.github/workflows`): `ci.yml` runs the lint, formatting, build and tests of web, API and the QEMU runner,
  the capture tests (with the Playwright check), the netcap tests, the integration tests, the image tests
  (`images`, on every PR), the visual suite (`visual`) and the quick browser test (`smoke`, outside PRs);
  `audit` blocks high-severity vulnerabilities. `security-scan.yml` runs **Trivy** every Monday on the eleven
  project images, the third-party images in compose and the Dockerfiles. It fails on high or critical severity **with a fix available**; an exception is justified in `trivy.yaml`.

## Smoke test (with the stack running)

After `docker compose up`, sign in once as admin to change the password, and run the end-to-end test
with it in `SMOKE_ADMIN_PASSWORD`:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/smoke-test.ps1
```

It checks: frontend (SPA), health, admin login, generation of activation keys,
sign-up with a key (user and analyst), file/link submission (MinIO),
listings and search (including by tag), permission blocks (403/401),
report creation, verdict/status update and authenticated download.

For the sandbox (with `SANDBOX_ENABLED=true`), the specific test opens an environment,
follows the provisioning, checks console/screenshot, validates the console
WebSocket, extends the deadline and discards the VM:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/smoke-sandbox.ps1
```

Visual check (screenshot of an authenticated page via CDP, no dependencies):

```powershell
node scripts/ui-shot.mjs "http://localhost:8080/entries/<id>" data/ui.png "<cookie dl_session>"
```

Visual tests without a database (front-end build + mocked API, Playwright in Docker):
screenshots of all screens and checks of the filters and the My Account flow.

```powershell
cd apps/web; npm run build; cd ../..
powershell -ExecutionPolicy Bypass -File scripts/ui-playwright/run.ps1
```

---

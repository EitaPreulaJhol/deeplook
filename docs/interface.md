# Interface

Interface language and look.

[← Back to the README](../README.md)

## Interface language

The interface exists in **Portuguese** and **English**. The language is chosen in **Minha Conta >
Preferências > Idioma** (My account > Preferences > Language; it applies to the account, on any
machine) or, before signing in, in the selector on the blue bar of the public pages (kept on this
machine). Without a choice it is Portuguese, even with the browser in English. Dates and numbers follow
the language (`13/11/2026` or `11/13/2026`).

- **Screens:** all of them go through the dictionaries in `apps/web/src/i18n`, one file per area
  (`entry`, `analysis`, `cases`, `admin`...) with Portuguese and English side by side on each line;
  TypeScript only accepts the area's keys, and the test rejects empty text or `{values}` that differ
  between the languages.
- **API errors:** the interface sends `Accept-Language` with its language, and the API translates the
  `error` and `details` of error responses (`apps/api/src/lib/messages-en.ts`, over 300 messages).
  Scripts that do not send the header keep getting Portuguese; for English, `Accept-Language: en`.
  The `tests/unit/messages-coverage.test.ts` test reads the API code and fails on an untranslated
  error message.
- **Status, risk and analyses:** the system status, the risk score and what the analyses stored
  (alerts, script findings, file type, failure reasons) come out in the requester's language
  (`Accept-Language`), including through the status token. The database keeps the Portuguese, and the
  API translates on output; old records come out translated too. When the language changes, the
  interface fetches again what was cached.
- **History, notifications and audit:** the detail the system writes comes out in the requester's
  language; the audit CSV follows the interface language (the link sends `?lang=`, which the API
  accepts on any route).
- **CSVs and specification:** the CSVs (sample list, audit, management report, indicators) follow
  the interface language, including the separator (`;` in Portuguese, `,` in English for Excel),
  and the OpenAPI specification comes out in the requester's language.
- **Still in Portuguese:** what people write (comments, resolutions, titles) and the STIX and MISP
  exports.
- `node scripts/check-i18n.mjs` counts the Portuguese text loose in the code (`--texts` lists each one)
  and rejects `t()` at module top level or inside `useMemo` without `locale` in the dependencies (the
  text would not follow a language change). Label tables at module top level use `localized()`. CI
  runs it with `--max 0`: text that isn't interface (an error only for developers, a value stored by
  the API) takes an `i18n-ok` comment with the reason, on the line or the one before.

## Interface (HP Service Manager 9 style)

The interface imitates the **HP Service Manager 9 web client**, without modernizing it: light theme,
Tahoma 12px, 24px controls, blue masthead, the **System Navigator** as a tree,
**document tabs** for each open screen, a single message bar,
per-record action toolbar and forms with the label on the left. The behavior of the
controls comes from the Carbon Design System; the look comes from the tokens and the skin:

| File | Role |
| --- | --- |
| `src/styles/_tokens.scss` | `--dl-*` tokens (colors, typography, measures) — single source of truth |
| `src/styles/hpsm.scss` | skin of the logged-in app: realigns Carbon's `--cds-*` tokens and styles the `hpsm-*`/`dl-*` components |
| `src/styles/auth.scss` | public pages (home, login, sign-up) |
| `src/styles/app.scss` | styles entry point + shell layout; lists the Carbon modules in use (selective CSS) |
| `src/styles/_carbon-theme.scss` | tokens of the light `g10` theme, emitted before the HPSM skin |

### My Account and preferences

The user's name at the top opens a submenu (My account, Change password, Preferences,
Sign out). At `/user` the user sees their data (read-only), changes the password — which
**ends all sessions** and requires a new login — and adjusts the preferences: home page (default: the
**Home Page** welcome screen, `/inicio`), records per page and reopening the tabs from the previous session. On the
**Notifications** tab, each person chooses which alerts reach the Inbox; those that require action (assignment, overdue,
report returned, resolution, YARA packs) always arrive.

| Method | Route | Function |
|---|---|---|
| PATCH | `/api/me/preferences` | Updates preferences (partial) |
| POST | `/api/me/password` | Changes the password and ends all sessions |

---

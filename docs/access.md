# Users and access

Roles, password policy, AD/LDAP, 2FA, passkeys and API tokens.

[← Back to the README](../README.md)

## Roles

| Role | What it can do |
|---|---|
| **USER** (friend) | Submit samples, view the global history (read-only) and "My Uploads". |
| **ANALYST** | Everything a USER can do + create reports, set status/verdict. |
| **ADMIN** | Everything + manage users and activation keys. |

---

### Restrict what regular users see

By default, everyone sees and exports the samples of everyone. In **Administration > Settings**, the
option "Regular users only see the samples they submitted themselves" closes this immediately and
with a record in the Audit log. It also applies to the API token.

- **What is left out:** another person's sample answers "not found". Lists, CSV, search, indicator
  card, related items, map, alerts and favorites only show their own, and the Global History is
  removed from the menu.
- **What stays:** the knowledge base, in full. Analysts and admins still see everything.

## Password policy

- **Format:** minimum of 8 characters, with at least one number and one special character
  (anything that is not a letter, including accented letters, a number or a space), and at most 72 bytes
  (bcrypt ignores what comes after; accented characters count as 2). It applies to sign-up,
  Change password and the "Set new password" screen; old passwords outside the rule keep working
  until the next change.
- **Validity:** 90 days since the last change (`PASSWORD_MAX_AGE_DAYS`; `0` turns it off).
  Admins do not expire.
  - **Before it expires:** during the last 7 days, the top of the app shows "Your password expires in N
    days. Change password", and the Password tab shows the validity.
  - **Expired:** login leads to the "Set new password" screen. Until the change, the rest of the system
    and the person's API tokens are blocked.
- **Administration:** the Users tab shows "password expired".
- **When installing the version with the policy,** the validity of existing accounts starts counting
  from that day.

## Login with AD/LDAP (optional)

Without `LDAP_URL`, nothing changes. With AD configured, the activation key and the normal
sign-up still apply.

- **Who can sign in:**
  - those with a local account sign in as usual;
  - those without one sign in with the username (or email) and the network password. The account is
    created on the first access, with the name and email from AD.
- **Role through groups:** `LDAP_ADMIN_GROUP` grants admin, `LDAP_ANALYST_GROUP` grants analyst;
  without a group, a regular user. The role is updated on every login and the change goes to the
  Audit log.
- **Groups within groups:** only apply with `LDAP_NESTED_GROUPS=true`, because enabling it may give a
  role to more people. The service account must be able to read the `memberOf` of the groups. Limits: up to
  200 groups per login; the primary group ("Domain Users") and groups from another domain are not included.
- **Password and 2FA:** AD accounts have no local password. Change, validity and reset stay in
  AD; DeepLook's 2FA still applies.
- **Security:**
  - TLS only: `ldaps://`, or `ldap://` with `LDAP_STARTTLS=true`, and a verified certificate
    (`LDAP_TLS_CA` with the PEM of the internal CA, mounted in the API container);
  - the search uses the service account, with the typed value escaped in the filter;
  - every failure shows "Invalid credentials", and the real reason goes to the Audit log;
  - the same login attempt limit applies;
  - an account suspended in DeepLook cannot sign in, even with the right password;
  - if the AD email already belongs to a local account, AD does **not** take over that account.
- **Who leaves AD:** every hour, an account removed or disabled in AD is suspended, with its sessions
  and tokens revoked, and the event goes to the Audit log. Reactivation is done by the admin. With AD
  offline nothing changes; if most accounts seem to have disappeared, it is most likely a configuration
  error, and nobody is suspended.
- **Status:** the System status shows an "AD/LDAP" line (connection, TLS and how many AD
  accounts exist).

```env
LDAP_URL=ldaps://dc01.empresa.local:636
LDAP_TLS_CA=/run/secrets/ca-empresa.pem
LDAP_BIND_DN=CN=svc-deeplook,OU=Servicos,DC=empresa,DC=local
LDAP_BIND_PASSWORD=...
LDAP_BASE_DN=DC=empresa,DC=local
LDAP_ANALYST_GROUP=CN=SOC-Analistas,OU=Grupos,DC=empresa,DC=local
LDAP_ADMIN_GROUP=CN=SOC-Admins,OU=Grupos,DC=empresa,DC=local
# optional: LDAP_USER_FILTER (default: sAMAccountName, userPrincipalName or mail = {login})
```

## Two-factor authentication (2FA)

Optional, per user, in **My Account > 2FA**:

1. **Enable 2FA** shows a QR code (and the key to type by hand) for an authenticator app:
   Google Authenticator, Microsoft Authenticator, Aegis, 1Password etc.
2. A 6-digit code from the app confirms the activation.
3. **10 recovery codes** appear, only once, with Copy and Download. Each one replaces the app code
   in one login (e.g. lost phone).

- **Login:** with 2FA active, the password is followed by a "Code" step. The session is only created with
  the right code. Whoever signs in with a recovery code is taken to the 2FA tab with a warning.
- **Generate new codes** and **Disable 2FA** ask for the password and a code.
- **Admin:** the Users tab shows who has 2FA and has **Disable 2FA** for whoever lost the phone
  and the codes (confirm the identity first).
- **Security:**
  - TOTP standard (RFC 6238);
  - secret stored encrypted (AES-GCM) with the data key: `DATA_KEY` from `.env` or, without it, a key
    derived from `SESSION_SECRET`;
  - recovery codes stored only as hashes;
  - a code cannot be used twice;
  - 5 attempts every 5 minutes at the code step;
  - everything goes to the Audit log.
- **Data key (`DATA_KEY`):** set it (`openssl rand -hex 32`, different from `SESSION_SECRET`) and keep it
  with the backup. On the next startup the API re-encrypts the already enabled 2FA with it, and from then
  on `SESSION_SECRET` can be changed without affecting 2FA. To change `DATA_KEY` itself, put the new key in
  `DATA_KEY` and the old one in `DATA_KEY_PREVIOUS`, restart and, once system status (Configuration) says
  the change is done, delete `DATA_KEY_PREVIOUS`.
- **Without `DATA_KEY`** (legacy mode), changing `SESSION_SECRET` invalidates the 2FA already enabled,
  because the secret can no longer be decrypted; system status warns while any account is in that
  situation. Login warns that 2FA must be set up again; recovery codes keep working, and the admin can
  disable 2FA for the person so they can enable it again.
- **API tokens** do not go through 2FA (they are for scripts).

## Passkeys (alternative sign-in)

Optional, per user, in **My Account > Passkeys**. A passkey (WebAuthn) lets someone sign in with the
device's biometrics, PIN or security key, without typing the password:

- **Registering:** only after signing in, with the account already created. It asks again for the
  password (and the 2FA code, if the account uses 2FA), because a passkey signs in without a password.
  Up to 10 per account; each has a name, a creation date and the last use. Removing one stops it from
  signing in.
- **Signing in:** the login screen has **Sign in with a passkey**. The device lists its accounts and
  the person picks one; no e-mail is typed. The password keeps working as before.
- **Password and 2FA:** the passkey requires the user verification (biometrics or PIN), so it counts as
  password and second factor: signing in with it does not ask for the 2FA code. AD accounts sign in
  through AD and have no passkeys.
- **Admin:** resetting a user's password also removes their passkeys. Every registration, removal and
  refused sign-in goes to the audit log.
- **Address:** a passkey is bound to the address where it was registered, and browsers only offer it over
  HTTPS (or `localhost`). Set `WEBAUTHN_ORIGIN` (e.g. `https://deeplook.company.com`; several, separated
  by commas) to fix the accepted address; empty, the page's own address is used. `WEBAUTHN_RP_ID` changes
  the credential's domain (default: the host of the first address). Changing the domain makes the
  registered passkeys stop working.

## API access (personal tokens)

Scripts can submit and query samples with a personal token, without going through the browser.

1. An **admin** enables the user in Administration > Users > **Enable API**. Without this
   enablement, no token works.
2. The user generates the token in **My Account > API tokens** (validity of up to 90 days).
   The token appears only once.
3. Use it in the `Authorization` header:

```bash
# list your own samples
curl -H "Authorization: Bearer dlk_..." "https://deeplook.exemplo/api/entries?scope=mine"
# submit a file
curl -H "Authorization: Bearer dlk_..." -F file=@amostra.exe -F tags=phishing \
  "https://deeplook.exemplo/api/entries/file"
# submit a link
curl -H "Authorization: Bearer dlk_..." -H "Content-Type: application/json" \
  -d '{"url":"https://site-suspeito.exemplo","title":"Link do e-mail"}' \
  "https://deeplook.exemplo/api/entries/url"
```

- **Allowed:** submit files, `.zip` (`/api/entries/zip`) and links; list and query
  samples, reports, history and IOCs.
- **Outside the token (403):** downloading the file, triage, reports, account and administration.
- **Documentation:** My Account > API tokens > **API documentation** (`/user/api`)
  lists the routes, the fields and examples. The OpenAPI 3.1 specification is at
  `/api/openapi.json` (with session or token) and is generated from the route validations.
- **Limit:** 120 requests per minute per token.
- **Password change:** changing the password or having it reset by the admin revokes the tokens; a
  change due to expired validity does not.
- **Revocation:** the user revokes in My Account; the admin revokes a token in the API tokens tab
  or withdraws the enablement, which revokes all of them at once. Suspending the account also cuts
  off access.

### Monitoring: system status by token

An external monitor (Uptime Kuma, Zabbix...) reads the same status as the **Administration >
Status** screen, without scraping HTML, with a **Monitoring** purpose token:

1. An **admin** with "API access" enabled generates the token in **My Account > API
   tokens**, choosing the purpose *Monitoring: only read the system status* (only admins see
   this option).
2. The monitor queries:

```bash
curl -H "Authorization: Bearer dlk_..." "https://deeplook.exemplo/api/status"
# 503 when the overall situation is "error" (for a monitor that only looks at the HTTP code)
curl -H "Authorization: Bearer dlk_..." "https://deeplook.exemplo/api/status?strict=1"
```

- The response carries `overall` (`ok`, `warn` or `error`, the worst of the checks), `checkedAt` and the
  `checks` list (database, MinIO, antivirus, queues, **file integrity**...).
- **Read-only and only this route:** the status token does not reach samples, administration or
  any other route, and the samples token does not read the status. If the owner stops being an admin,
  the token stops working immediately.
- **10 s cache** (and one check at a time): `checkedAt` shows the age, and a monitor that asks every
  few seconds does not turn into a flood of queries to the database, MinIO, ClamAV and LDAP. Use `GET`;
  `HEAD` does not work for tokens.
- Do not confuse it with `/api/health/ready`, which is public and only says *ok* or *not ok* (used by
  compose): the token-based status is authenticated and carries the detail (addresses, versions, latencies).

### Indicator feed: TAXII 2.1 and MISP

Another tool fetches the indicators by itself, without anyone exporting a file, with a **Indicator
feed** purpose token (only an **admin** generates it, with "API access" enabled):

- **TAXII 2.1** (OpenCTI, Microsoft Sentinel and others): discovery at `/api/taxii2/`, root
  `/api/taxii2/deeplook/` and one collection, **DeepLook Indicators**. It has the objects (with
  `added_after`, `limit`, `next`, `match[type]` and `match[id]`), the object, the versions and the
  manifest. Authentication by `Authorization: Bearer <token>` or **Basic** with any username and
  the token as the password (the Sentinel TAXII connector only speaks Basic). Basic applies only to these routes.
- **MISP feed**: in MISP, *Sync Actions > Feeds > Add Feed*, format **MISP Feed**, URL
  `https://deeplook.exemplo/api/feeds/misp` and, under *Headers*, `Authorization: Bearer <token>`.
  MISP reads the `manifest.json` and fetches one event per sample.

```bash
curl -H "Authorization: Bearer dlk_..." "https://deeplook.exemplo/api/taxii2/"
curl -u "feed:dlk_..." "https://deeplook.exemplo/api/taxii2/deeplook/collections/"
curl -H "Authorization: Bearer dlk_..." "https://deeplook.exemplo/api/feeds/misp/manifest.json"
```

- **What goes out:** only the indicators of **malicious or suspicious** samples, outside the trash, and
  **never** those on the allowlist or the **company domains** (with their subdomains, emails and
  URLs). An indicator that also appears in a clean sample goes out with the verdict of the worst one.
- **The same ids** as the `.stix.json` and `.misp.json` files on the card: whoever has already imported a
  file does not get a duplicate.
- **Updates:** the version of each indicator is the latest change to its samples, so whoever fetches with
  `added_after` also receives the sample that **became** malicious later. The set is recalculated at most
  once a minute. When a sample stops being malicious, the indicator disappears from the collection, but
  TAXII does not notify whoever already had it.
- **Public address:** the discovery links use `https` when `COOKIE_SECURE=true` (behind the Tunnel, nginx
  receives `http`).
- **Limit:** 1200 requests per minute for this token (MISP fetches one file per event); the others keep
  120. If the owner stops being an admin, the token stops working.

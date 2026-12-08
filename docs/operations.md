# Operations and security

Backup, integrity, audit log, Cloudflare Tunnel, monitoring, alerts and security notes.

[← Back to the README](../README.md)

## Backup and restore

In **Administration > Backup** (admin only), **Generate backup** builds in the background a ZIP
containing:
- the database (`pg_dump`, custom format);
- the MinIO files: evidence, captures and, if checked, the sample files;
- a `manifest.json` with version, date, counts and the SHA-256 of each part;
- a `LEIA-ME-RESTAURACAO.txt` (restore instructions).

How it works:
- One backup at a time. The screen shows the stage and the progress, and **Download** appears when
  it finishes.
- The ZIP stays until it expires (`BACKUP_RETENTION_DAYS`, default 7 days): in the **backup folder**, if
  `BACKUP_DIR` is set (below), or in the bucket (`backups/`), on the same disk as the data.
- It only downloads with an admin logged in (an API token does not work).
- **ZIP password:** provided when generating (12 characters or more), with AES-256 in the WinZip standard,
  which **7-Zip** opens (plain `unzip` does not). It is not stored: without it, the backup cannot be opened.
  The file names inside the ZIP are not encrypted. Exporting without a password requires ticking the option
  and confirming.
- Generating, downloading and deleting go to the Audit log.

> **With the sample files, the ZIP contains real malware.** Store it the same way as the samples.
> The manifest says what went in (`containsMalware`).

### Scheduled backup

In **Administration > Backup**, the **Scheduled backup** section enables automatic generation: days of the
week (every day means ticking all seven) or a day of the month (1 to 28), and the time. The time applies in the
time zone of the browser of whoever saved it. A calendar with this month and the next marks the days and lists
the upcoming runs before saving.

- **Password:** the scheduled ZIP is always created with the password `BACKUP_SCHEDULE_PASSWORD` from `.env`
  (12+ characters). The one on screen is not stored, so the schedule uses this one. Without it, the schedule
  does not turn on; with fewer than 12 characters, the API does not start and says why. **Keep the password
  outside the server**: without it, the backup cannot be opened.
- **Content:** includes the sample files (malware), protected by the password.
- **Destination:** the same as the others. With `BACKUP_DIR`, it goes to the folder outside the disk (below); without it,
  it stays in the bucket, on the same disk as the data.
- **API down at the scheduled time:** the backup goes out once when it comes back, and the calendar continues.
  With another backup running, it waits and goes out in the minute after the previous one ends.
- In the list, it appears as **Scheduled** under "By"; the schedule change goes to the Audit log.
- **When something goes wrong, it warns.** With the schedule on, the **Backup** check on the status page
  turns **error** (red) when:
  - the last scheduled one failed;
  - the scheduled time has passed (with 6 h of slack) without any backup ready;
  - the backup folder has a problem;
  - the password is missing.

  The Backup tab shows the same reason. A monitor with the status token and `?strict=1` gets
  **503**, so Uptime Kuma or Zabbix raise the alarm without new configuration. Times before the schedule was
  turned on do not count. With the schedule off, none of this becomes an error.

### Backup folder outside the disk

Without configuration, the ZIP stays in the bucket, and the bucket and Postgres share the same disk
(`./data`): losing the disk loses the data **and** the backup. With `BACKUP_DIR` in `.env`, the ZIP is
written to a host folder, which you point to an external disk or a mounted NAS. **Taking this folder off
the disk is the responsibility of whoever configures the environment**; DeepLook only writes to it.

```bash
sudo mkdir -p /mnt/externo/deeplook
sudo touch /mnt/externo/deeplook/.deeplook-backups   # the marker: see below
sudo chown -R 1000:1000 /mnt/externo/deeplook         # the API runs as uid 1000
echo 'BACKUP_DIR=/mnt/externo/deeplook' >> .env
docker compose up -d                                  # recreates the API with the folder mounted
```

- **The `.deeplook-backups` marker:** with the disk unmounted, the mount point becomes an empty folder
  **on the main disk**, and the backup would be written there without anyone noticing. Without the marker
  in the folder, the API refuses to write and says why, on the Backup tab and on the status page
  (**Backup**).
- **On the disk:** `deeplook-backup-AAAA-MM-DD-<id>.zip` and a `.sha256` beside it, to check a copy with
  `sha256sum -c`. Both are only readable by uid 1000. The ZIP is built under a temporary name
  (`.<name>.partial`) and renamed at the end, so whoever syncs the folder never copies a half-written ZIP
  (exclude `*.partial` from `rsync`).
- **Expiry and deletion** remove from the folder only the ZIP and the `.sha256` that the API wrote. The rest
  of the folder (your copies, other files) is not touched.
- **Backups made before the configuration** remain in the bucket and download normally until they expire.
- A file missing from the folder (disk unmounted, moved) makes **Download** respond with the reason, instead
  of an error.

To restore, use `scripts/restore.sh`. It runs in the API image (the host only needs Docker), asks
for the ZIP password (or reads `RESTORE_PASSWORD`) and always checks the whole ZIP against
`manifest.json` before writing anything:

```bash
scripts/restore.sh deeplook-backup-AAAA-MM-DD-xxxxxx.zip --check       # only checks; changes nothing
scripts/restore.sh deeplook-backup-AAAA-MM-DD-xxxxxx.zip --rehearsal   # rehearsal (below)
scripts/restore.sh deeplook-backup-AAAA-MM-DD-xxxxxx.zip               # restores into this installation
```

- **`--check`:** opens the ZIP and checks the size and SHA-256 of each file. A tampered or truncated ZIP,
  or a wrong password, is refused with the reason.
- **`--rehearsal`:** restores into a temporary database and bucket, compares the counts of samples,
  reports, users and cases with those in the manifest, and deletes both. It proves the backup comes back
  without touching the installation, and can run with DeepLook up. Worth repeating from time to time: a
  backup that was never restored is an assumption.
- **No option:** stops the API and the web, replaces the database (in a single transaction: if it fails
  midway, the database stays as it was) and puts the files back in the bucket. It asks for confirmation;
  on an installation that already has samples, it requires `--force`. Then `docker compose up -d`: newer
  migrations run by themselves.
- The ZIP must be readable by the API user (uid 1000), like the ones it writes to the backup folder.

By hand, without the script, the `LEIA-ME-RESTAURACAO.txt` inside the ZIP has the walkthrough with `7z`,
`pg_restore` and `mc`.

- **Data key:** use the same one as the source installation, because it is not in the ZIP: `DATA_KEY` or,
  if the source did not have it, `SESSION_SECRET`. With a different one, the enabled 2FA stop working
  (only the recovery codes work).
- **Backup without the samples:** the cards come back, but the files do not. Download responds "file
  is not in storage"; the analysis already done stays on the card.

## File integrity

Every stored file must have the SHA-256 (and the size) that the card recorded at submission. This catches
silent storage corruption and tampering with the bucket from outside the API.

- **On download:** the SHA-256 is computed while the bytes go out, without reading the file twice.
  The file is **delivered regardless** (refusing would take away the analyst's only remaining copy); what
  changes is the record.
- **Mismatch:** the sample is flagged, the card shows a red warning (and the **Integrity** field, in Details,
  with the date of the last check), the **Audit log** records *File diverges from the SHA-256 on the card* with
  the expected and computed hashes, and subsequent downloads go out with the header
  `X-DeepLook-Integrity: mismatch`. The audit log only records a *change* of state: re-checking the same damaged
  file does not fill the trail.
- **Interrupted download** has no verdict and flags nothing.
- **Periodic verification:** in the background, the server reads the samples and checks the SHA-256, starting with
  those never checked and continuing with those checked longest ago, until the budget of the round is used up.
  It catches corruption without waiting for someone to download. An object that **went missing** from the bucket
  is also flagged. A read failure (MinIO down) does not flag anyone.
- **Verified again** (the object was restored): the flag is removed and the Audit log records it.
- **What to do with a flagged sample:** restore the object from the backup (the ZIP carries the SHA-256 of each
  file) or resubmit the sample; the scrub and the next download clear the flag.
- **Status:** the *File integrity* check turns orange with diverging samples and appears in the token-based
  status (`/api/status`).
- Adjust with `INTEGRITY_SCRUB_INTERVAL_MINUTES` (default 60; `0` turns it off) and
  `INTEGRITY_SCRUB_MAX_MB` (default 512 per round).

---

## Hash-chained audit log

Each **Audit** record carries a sequence number, the hash of the previous record and its own hash
(SHA-256 over the fields that do not change once written). Whoever alters a record directly in the
database breaks its hash; whoever deletes one from the middle breaks the sequence.

- **Check:** on startup and every hour, the API walks the chain. The **Audit** tab shows
  `Cadeia íntegra` with the head (sequence and start of the hash) or an error with the first record
  that does not match; system status (**Auditoria**) turns red, and `/api/status` by token carries
  the same.
- **Earlier history:** records from before this version join the chain on the first startup, in the
  order they were written.
- **CSV:** **Export CSV** carries each record's sequence and hash.
- **Anchors outside the database:** the head goes into the `manifest.json` of every backup and into
  the API log on each check. Restore (`scripts/restore.sh`, including the rehearsal) checks the
  restored database's chain against the head in the manifest.
- **What it does not cover:** whoever controls the database can rewrite the whole chain, or delete
  the last records, and it stays internally consistent. Only comparing against a head kept elsewhere
  (a backup taken off the machine, the log) catches that. The periodic check also flags a chain that
  shrinks below the highest head the API has seen since it started.

---

## Cloudflare Tunnel (on the host, outside Docker)

In production, with the Tunnel, set `COOKIE_SECURE=true`. On startup, the cookie is renamed to
`__Host-dl_session` and whoever was logged in signs in again once. The real IP comes from `CF-Connecting-IP`,
accepted only from the gateway of the `deeplook` network (that is how the host's `cloudflared` arrives through the
published port) and from loopback; from another container it is ignored. Changed `DEEPLOOK_SUBNET`, or running
`cloudflared` in a container? Adjust `REAL_IP_FROM` in `.env`. Do not publish the web port on any address other
than `127.0.0.1` without reviewing this (`set_real_ip_from` in `apps/web/nginx.conf`).

DeepLook only publishes `127.0.0.1:8080`, so install the official `cloudflared`
on the host and point the tunnel to that port:

```bash
# example (adjust to your OS/package manager)
cloudflared tunnel login
cloudflared tunnel create deeplook
cloudflared tunnel route dns deeplook deeplook.seu-dominio.com
```

`config.yml` (typically at `/etc/cloudflared/config.yml` or `~/.cloudflared/config.yml`):

```yaml
tunnel: deeplook
credentials-file: /etc/cloudflared/<UUID>.json
ingress:
  - hostname: deeplook.seu-dominio.com
    service: http://localhost:8080
  - service: http_status:404
```

```bash
cloudflared tunnel run deeplook
# or install it as a service:  cloudflared service install
```

As the traffic reaches Cloudflare over HTTPS, set in `.env`:

```
COOKIE_SECURE=true
```

---

## Monitoring (Administration › Monitoring)

An admin-only tab, refreshed every 10 s, to see the operational load and stop what needs stopping.
Every action goes to the audit log.

- **Sandbox environments:**
  - **what it shows:** the active environments, with who opened them, the sample, the phase, since
    when, how long until they expire (orange in the last 10 min) and each VM's CPU and memory;
  - **limits:** how many environments are in use out of `SANDBOX_MAX_ACTIVE`, and who is at the
    `SANDBOX_MAX_PER_USER` limit;
  - **Sandbox node:** CPU, memory and disk from the runner/host;
  - **orphans:** this installation's orphan VMs and ISOs, counted by the same rule as the automatic
    cleanup, with a **Clean up now** button. The template and VMs without this installation's tag
    are never included;
  - **stop** one, the selected ones or **all**. "All" asks you to type the number of environments.
    Stopping runs the final artifact collection and deletes the VM. Whoever opened it gets a notice,
    with the optional reason, and the sample records "stopped by administration".
- **Analysis queues:** capa, Ghidra, unpack, oletools, QR, emulation, APK, configuration, .NET,
  Suricata and memory dump.
  - **each row shows:** pending (and scheduled retries), running (and for how long), done and
    failed in 24 h, average and p95 time, and the service on System status;
  - **Pause:** the queue stops taking new work, and what is running finishes. The pause survives an
    API restart, and System status stays orange while it lasts;
  - **Jobs:** the list of pending, running and failed jobs.
    - **Cancelling** a pending job leaves it as failed, with the reason "cancelled by
      administration".
    - On a running job, the API interrupts the request. The service notices the closed connection
      and kills the tool in about 1 s. In unpack, which runs inside its own process, the container
      exits and comes back clean (with `UNPACK_RECYCLE`, the default).
    - **Retry** sends a failure (or those of the last 24 h) back to the queue, from scratch.
- **Platform:**
  - the API: memory, event loop delay and static analysis worker restarts;
  - the Sigma re-evaluation and YARA retroscans;
  - the database and MinIO sizes (the latter computed every 15 min).
- **History:** one sample per minute, kept for 7 days, with 24-hour charts (15-min intervals) and
  7-day charts (1-hour intervals). It shows active environments and the limit, the queue, running,
  done and failed analyses, API memory, the event loop and the sandbox node. It also has each
  queue's time per day. Every chart has the equivalent table.

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/admin/monitor` | The snapshot: sandbox, queues and platform |
| GET | `/api/admin/monitor/history` | History (`range=24h\|7d`) and queue time per day |
| POST | `/api/admin/monitor/sandbox/stop` | Stops environments (`{ ids }` or `{ all: true }`, optional `reason`) |
| POST | `/api/admin/monitor/sandbox/orphans/sweep` | Cleans up this installation's orphan VMs and ISOs now |
| PATCH | `/api/admin/monitor/queues/:queue` | Pauses or resumes the queue (`{ paused }`) |
| GET | `/api/admin/monitor/queues/:queue/jobs` | Queue jobs (`state=pending\|running\|failed`, `page`) |
| POST | `/api/admin/monitor/queues/:queue/cancel` | Cancels jobs (`{ ids }` or `{ allPending: true }`) |
| POST | `/api/admin/monitor/queues/:queue/retry` | Retries failures (`{ ids }` or `{ failedSinceHours }`) |

## Centralized alert log

With `ALERT_LOG_DIR` in `.env`, the API writes to `deeplook-alerts.jsonl`, in that folder, one JSON
line per alert, for a collector (Filebeat, Fluent Bit, rsyslog, Wazuh) to ship to the SIEM. Without
the variable, nothing is written. Each line carries `time`, `level` (`info`, `warn` or `error`),
`code`, `message` (in Portuguese) and `context`:

| `code` | When |
|---|---|
| `backup.failed` | a backup (scheduled or from the screen) failed |
| `status.down` / `status.recovered` | a system status component went to error / came back (checked every 5 min) |
| `audit.chain_broken` / `audit.chain_ok` | the audit chain broke / checks out again (checked hourly) |
| `integrity.mismatch` | a stored file doesn't match the record's SHA-256 (on download or in the periodic check) |
| `yara.update_held` | a YARA rule update was held for approval |

The same state doesn't repeat: a component that goes down produces one line when it falls and
another when it comes back. The file is opened in append mode on every line, so `logrotate` (with
`create` or `copytruncate`) works without restarting the API. A write failure only goes to the API
log.

## Security and warnings

- ⚠️ The DeepLook server **never executes** the samples: the analysis services only read them,
  without network. A sample only runs inside the [analysis sandbox](sandbox.md#analysis-sandbox-qemukvm), a
  throwaway QEMU VM on an isolated network, when an analyst opens it. Handle downloaded files in an
  isolated environment too.
- The QEMU runner has **no Docker socket**, runs as a non-root user, has a read-only root, only
  `/dev/kvm` and the `data/qemu` volume, QEMU's own seccomp sandbox and a single internal network
  (`sandbox`) with no host route. The API is its only client; the template is never written. A
  QEMU/KVM escape is still a host risk: for production, run the runner on a **separate host** (or at
  least a separate Docker host) from the API, database and MinIO. See the
  [QEMU guide](qemu.md#8-security).
- The objects are kept in a **private** bucket in MinIO; download only happens through an
  authenticated API endpoint.
- **"Download sample" delivers a ZIP with the password `infected`** (ZipCrypto cipher, which
  Windows Explorer opens without installing anything), so the machine's antivirus doesn't delete
  the file and nobody runs it with a double-click. The password is public: the cipher is only
  packaging. The original file is under **More ▸ Download original file…**, with a confirmation.
  In the API: `GET /api/entries/{id}/download?format=zip` (without `format`, the raw file, as
  before). The audit log records each download's format.
- Sign-up requires an **activation key** generated by an admin.
- Passwords use **bcrypt hashing**; the session uses an **httpOnly cookie**. The database stores only the SHA-256
  of the cookie (as with API tokens), so neither the database nor a backup yields valid sessions.
  With `COOKIE_SECURE=true` the cookie is called `__Host-dl_session`: another subdomain of the same
  domain cannot write or replace it.
- A request that changes something coming from **another site**, including another subdomain of your
  domain, is refused with 403 (the browser reports this in `Sec-Fetch-Site`). The same applies to
  the console's WebSocket. Scripts with an API token do not send this header and are not affected.
- The API only accepts connections from the **internal `deeplook` network** (fixed subnet, `DEEPLOOK_SUBNET`) and from
  its own container. The isolated capture browser is on another network and cannot reach the API,
  even if a malicious page compromises it; only that network's nginx reports the client IP.
- The capture network is internal and exits only through `egress`: a compromised browser cannot reach the
  LAN, the host or an internal address, because there is no route outside the proxy.
- The logs of the API and nginx keep the path without the query string, because search and the indicator card carry
  victim URLs, with tokens or emails.
- `web`, the API, capture, egress and the analysis services run **as non-root and with no capabilities**, with a **read-only** filesystem
  and a process limit. The API writes only to `/tmp`, which is a disk volume (`api-tmp`) and not memory, because without
  `BACKUP_DIR` the whole backup ZIP is assembled there. Leftovers from an interrupted backup or ISO are deleted on
  startup. Prisma CLI telemetry is disabled (`CHECKPOINT_DISABLE`). The final images do not include `npm`. nginx does not
  reveal its version, sends `Permissions-Policy`, `Cross-Origin-Opener-Policy` and
  `Cross-Origin-Resource-Policy`, and hashed assets are cached for one year.
- The database, MinIO and ClamAV run with `no-new-privileges` and **only the capabilities that each one's
  entrypoint needs** (measured one by one: starting, writing and restarting with their own data). The database keeps
  `CHOWN`, `DAC_OVERRIDE`, `SETGID` and `SETUID`. MinIO keeps only `DAC_OVERRIDE`. ClamAV, which reads malicious files,
  keeps those four plus `FOWNER`. The other default Docker capabilities, such as `NET_RAW`, `MKNOD` and `SYS_CHROOT`,
  are dropped.
- `egress` refuses the 80 ports that Chromium itself refuses (SMTP, SSH, IRC, NFS...), measured in the image's
  browser, even if the browser is compromised. No other port is blocked, because phishing on a high port needs to be captured.
- `Cross-Origin-Opener-Policy` only applies to a trusted origin (HTTPS or `localhost`), which are the two access paths
  (the Tunnel and the port on `127.0.0.1`). Over HTTP under another name the browser ignores it and writes a warning to the
  console, with no functional effect.
- The **CSP** only runs scripts from DeepLook itself (no inline script, no `eval`) and turns on **Trusted
  Types** (`require-trusted-types-for 'script'; trusted-types 'none'`): `innerHTML`, `document.write` and
  the like refuse any string, and no policy can be created to get around it. The interface never writes
  HTML from a string (React builds the elements), so a script injected into one of those places is
  blocked by the browser. Browsers without Trusted Types (Firefox before 148, Safari before 26) ignore
  the two directives and keep the rest of the CSP. The screen scenarios and the visual suite run with the
  production CSP and fail on any violation.
- HSTS `includeSubDomains` applies to the subdomains of the address that serves DeepLook: use a dedicated name
  (for example, `deeplook.exemplo`), and not the root domain, if other subdomains are still served over HTTP.

---

# Configuration

Every environment variable.

[← Back to the README](../README.md)

## Environment variables

| Variable | Description | Default |
|---|---|---|
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | PostgreSQL credentials. With the default password (`deeplook` or the one in `.env.example`) the API does not start in production; in an existing database, change it with `ALTER USER` before changing `.env` ([checklist](implantacao.md)) | `deeplook` |
| `DATA_KEY` | Data key: encrypts the 2FA secret in the database (32+ characters, different from `SESSION_SECRET`; keep it with the backup). Empty, the key is derived from `SESSION_SECRET` | — |
| `DATA_KEY_PREVIOUS` | Only while changing `DATA_KEY`: the old key, so startup re-encrypts with the new one | — |
| `SESSION_SECRET` | Secret for the session cookies (long and random, minimum of 32 characters in production); with the default value the API does not start | — |
| `SESSION_TTL_HOURS` | Maximum session lifetime (hours), even with continuous use | `168` |
| `SESSION_IDLE_MINUTES` | Expires the session after N minutes without user activity (warning 2 min before) | `30` |
| `SLA_WARN_HOURS` | A sample not completed for more than N hours in its current status gets an orange dot (alert) | `24` |
| `SLA_LATE_HOURS` | Above N hours it turns red and enters the "Overdue" queue | `72` |
| `SLA_P1_HOURS` · `SLA_P2_HOURS` · `SLA_P4_HOURS` | deadlines for priorities P1, P2 and P4 ("alert/overdue" in hours); P3 uses `SLA_WARN_HOURS`/`SLA_LATE_HOURS` | `2/4` · `8/24` · `72/120` |
| `SLA_ESCALATE_PRIORITY` | on entering alert, the owner is notified (without an owner, the analysts); on going overdue, the admins too. `true`: on going overdue, the priority rises one level | `false` |
| `REPORT_REVIEW_REQUIRED` | `true`: a report is only published with the approval of another analyst (four eyes) | `false` |
| `RETENTION_DAYS` | deletes the **file** of completed samples older than N days (card, reports, IOCs and hash are kept); `0` turns it off | `0` |
| `BACKUP_RETENTION_DAYS` | days until the backup ZIP (Administration > Backup) expires and leaves the bucket or the folder | `7` |
| `BACKUP_PG_DUMP` | the `pg_dump` command used in the backup (version 16 or newer; the API image already includes it) | `pg_dump` |
| `BACKUP_SCHEDULE_PASSWORD` | password of the scheduled backup ZIP (12+ characters; days and time on the Backup tab). Empty, the schedule does not turn on | — |
| `ALERT_LOG_DIR` | host folder of the centralized alert log (`deeplook-alerts.jsonl`, one JSON line per alert); must be writable by uid 1000. Empty: off | — |
| `BACKUP_DIR` | host folder where the backup ZIP is written (external disk, NAS); must be writable by uid 1000 and contain the `.deeplook-backups` file. Empty: the ZIP stays in the bucket, on the same disk as the data | — |
| `INTEGRITY_SCRUB_INTERVAL_MINUTES` | how often, in minutes, the server checks the SHA-256 of the stored files; `0` turns it off | `60` |
| `INTEGRITY_SCRUB_MAX_MB` | how much to read per round of the periodic check (a file larger than that is still checked, on its own) | `512` |
| `WEBAUTHN_ORIGIN` · `WEBAUTHN_RP_ID` | passkeys: address(es) of DeepLook as the browser shows it, and the credential's domain (empty: the page's own address and its host) | — · — |
| `LDAP_URL` · `LDAP_STARTTLS` · `LDAP_TLS_CA` | AD login (empty turns it off); `ldaps://` or `ldap://` + StartTLS; PEM of the CA that signs the AD certificate | — · `false` · — |
| `LDAP_BIND_DN` · `LDAP_BIND_PASSWORD` · `LDAP_BASE_DN` | service account and search base | — |
| `LDAP_USER_FILTER` · `LDAP_ATTR_NAME` · `LDAP_ATTR_MAIL` | filter (`{login}` = what was typed) and the name and email attributes | AD default · `displayName` · `mail` |
| `LDAP_ANALYST_GROUP` · `LDAP_ADMIN_GROUP` | DNs of the groups that grant the role (without a group, regular user) | — |
| `LDAP_NESTED_GROUPS` | `true`: groups nested within these groups also grant the role | `false` |
| `PASSWORD_MAX_AGE_DAYS` | password validity in days (admins do not expire); `0` turns it off | `90` |
| `VT_API_KEY` | VirusTotal key (external reputation); empty turns it off | — |
| `ABUSECH_AUTH_KEY` | abuse.ch key: enables MalwareBazaar, URLhaus and ThreatFox | — |
| `ABUSEIPDB_API_KEY` | AbuseIPDB key (IPs) | — |
| `RDAP_ENABLED` | `true`: looks up the links' domain registration (RDAP); only the domain leaves | `false` |
| `HASHLOOKUP_ENABLED` | `true`: looks up the SHA-256 in CIRCL's hashlookup (known file) | `false` |
| `INTERNETDB_ENABLED` | `true`: looks up the links' IP in Shodan's InternetDB | `false` |
| `CT_ENABLED` | `true`: looks up the host's certificates on crt.sh (Certificate Transparency) | `false` |
| `PASSIVE_DNS_ENABLED` | `false`: does not ask VirusTotal for the domain's resolutions (with `VT_API_KEY`) | `true` |
| `CLAMAV_HOST` | `clamd` host (`clamav` service of compose); empty turns the antivirus off | `clamav` |
| `CLAMAV_PORT` | `clamd` port | `3310` |
| `CAPTURE_URL` | isolated browser service (link page capture); empty turns it off | `http://capture:3100` |
| `CAPTURE_TOKEN` | token shared between the API and the `capture` service (16+ characters) | — |
| `CAPA_URL` | function analysis service (capa and FLOSS); empty turns it off | `http://capa:3200` |
| `CAPA_TOKEN` | token shared between the API and the `capa` service (16+ characters) | — |
| `CAPA_MAX_MB` | executables larger than this do not go to capa (the service has the same ceiling) | `32` |
| `CAPA_TIMEOUT_S` / `FLOSS_TIMEOUT_S` | maximum time of each tool, in the service | `600` / `300` |
| `CAPA_FILE_TIMEOUT_S` | Windows executable whose function analysis did not finish: cap of the file-level-only rules; `0` turns it off | `60` |
| `CAPA_REQUEST_TIMEOUT_S` | how long the API waits for an analysis (above the sum of the three) | `1100` |
| `CAPA_MEM_LIMIT` | memory of each `capa` container | `3g` |
| `CAPA_WORKERS` | capa analyses at a time (`capa` containers; each one with up to `CAPA_MEM_LIMIT`) | `2` |
| `CAPA_REUSE_MAX_MB` | Windows executables up to this size: FLOSS reuses capa's analysis instead of redoing it (same result, faster); `0` turns it off | `8` |
| `CAPA_RECYCLE` | a new container for each analysis; `false` = long-lived process | `true` |
| `GHIDRA_URL` | Ghidra service (on demand); empty turns it off | `http://ghidra:3300` |
| `GHIDRA_TOKEN` | token shared between the API and the `ghidra` service (16+ characters) | — |
| `GHIDRA_MAX_MB` | executables larger than this do not go to Ghidra | `32` |
| `GHIDRA_TIMEOUT_S` | ceiling of the analysis in the service (the automatic analysis stops at 70% of it and the summary still comes out) | `900` |
| `GHIDRA_REQUEST_TIMEOUT_S` | how long the API waits for an analysis | `1300` |
| `GHIDRA_HEADLESS_MAXMEM` / `GHIDRA_MEM_LIMIT` | Java heap and container memory | `3G` / `6g` |
| `GHIDRA_DECOMPILER_MAX_MB` | memory of each native decompiler process (up to two, besides the heap); `0` turns it off | `1024` |
| `GHIDRA_LIGHT_MB` | executables above this are analyzed without the `switch` analyzer (faster); `0` turns it off | `5` |
| `GHIDRA_RECYCLE` | a new container for each analysis; `false` = long-lived process | `true` |
| `GHIDRA_MAX_PSEUDO_MB` | ceiling of the pseudo-C of every function (code in total), in the service and the API | `32` |
| `UNPACK_URL` | unpacking service; empty turns it off | `http://unpack:3400` |
| `UNPACK_TOKEN` | token shared between the API and the `unpack` service (16+ characters) | — |
| `UNPACK_MAX_MB` | executables larger than this do not go to the unpacker | `64` |
| `UNPACK_TIMEOUT_S` | maximum time of an unpacker, in the service | `180` |
| `UNPACK_REQUEST_TIMEOUT_S` | how long the API waits for a job (above `UNPACK_TIMEOUT_S`) | `400` |
| `UNPACK_MAX_FILES` / `UNPACK_MAX_TOTAL_MB` | how many files (from 1 to 100, the maximum the API accepts in one response; beyond that the service adjusts and warns in the log) and how many combined MB come out of a sample | `50` / `256` |
| `UNPACK_MEM_LIMIT` / `UNPACK_RECYCLE` | container memory; a new container for each job | `2g` / `true` |
| `OLETOOLS_URL` | document analysis service (oletools); empty turns it off | `http://oletools:3500` |
| `OLETOOLS_TOKEN` | token shared between the API and the `oletools` service (16+ characters) | — |
| `OLETOOLS_MAX_MB` | larger documents do not go to oletools | `32` |
| `OLETOOLS_TIMEOUT_S` / `OLETOOLS_MEM_LIMIT` | ceiling of one analysis and container memory | `120` / `1g` |
| `OLETOOLS_REQUEST_TIMEOUT_S` | how long the API waits for an analysis (above `OLETOOLS_TIMEOUT_S`) | `300` |
| `OLETOOLS_RECYCLE` | a new container for each analysis; `false` = long-lived process | `true` |
| `EMULATE_URL` / `EMULATE_TOKEN` | emulation service (Speakeasy); empty URL turns it off; token 16+ characters | `http://emulate:3600` / — |
| `EMULATE_MAX_MB` / `EMULATE_RUN_S` | largest file emulated and emulation time | `32` / `60` |
| `EMULATE_TIMEOUT_S` / `EMULATE_REQUEST_TIMEOUT_S` / `EMULATE_MEM_LIMIT` | ceiling of one analysis, API wait and container memory | `180` / `300` / `1g` |
| `ANDROID_URL` / `ANDROID_TOKEN` | APK service (androguard); empty URL turns it off | `http://android:3700` / — |
| `ANDROID_MAX_MB` / `ANDROID_TIMEOUT_S` / `ANDROID_MEM_LIMIT` | largest APK, ceiling of one analysis and container memory | `100` / `180` / `1g` |
| `EXTRACT_URL` / `EXTRACT_TOKEN` | configuration and memory service (CAPE); empty URL turns it off | `http://extract:3800` / — |
| `EXTRACT_MAX_MB` / `EXTRACT_TIMEOUT_S` / `EXTRACT_MEM_LIMIT` | largest file, ceiling of one analysis and container memory | `64` / `300` / `2g` |
| `DOTNET_URL` / `DOTNET_TOKEN` | .NET decompilation service (ILSpy); empty URL turns it off | `http://dotnet:3900` / — |
| `DOTNET_MAX_MB` / `DOTNET_TIMEOUT_S` / `DOTNET_DECOMPILE_S` / `DOTNET_MEM_LIMIT` | largest assembly, ceiling of one analysis, ILSpy ceiling and container memory | `30` / `240` / `200` / `2g` |
| `JAR_URL` / `JAR_TOKEN` | Java decompilation service (CFR); empty URL turns it off | `http://jar:4000` / — |
| `JSDEOB_URL` / `JSDEOB_TOKEN` | JavaScript deobfuscation service (webcrack); empty URL turns it off | `http://jsdeob:4100` / — |
| `PYDEC_URL` / `PYDEC_TOKEN` | Python decompilation service (pycdc); empty URL turns it off | `http://pydec:4200` / — |
| `ML_URL` / `ML_TOKEN` | ML models service (StringSifter and EMBER2024); empty URL turns it off | `http://ml:4300` / — |
| `JAR_MAX_MB` / `JAR_TIMEOUT_S` / `JAR_DECOMPILE_S` / `JAR_MEM_LIMIT` | largest JAR, ceiling of one analysis, CFR ceiling and container memory | `30` / `240` / `200` / `2g` |
| `SANDBOX_SCRIPTS` | Records the scripts as they ran in the VM (PowerShell 4104 and AMSI) | `true` |
| `SANDBOX_GUEST_TIMEOUT_S` | how long to wait for each command in the VM; raise it on a slow server | `45` |
| `SANDBOX_REBOOT_DELAY_S` | Windows restart asked for at launch: how many seconds after the run | `240` |
| `SANDBOX_NETWORK` | VM network when the analyst picks none: `fake` (simulated internet) or `isolated` | `fake` |
| `SANDBOX_DROPPED_MAX_FILES` / `SANDBOX_DROPPED_MAX_MB` | files the sample wrote, recovered as child samples: how many per run (`0` turns it off) and the cap for each | `10` / `32` |
| `SANDBOX_MEMDUMP_MAX_MB` / `SANDBOX_MEMDUMP_MAX_PROCESSES` / `SANDBOX_MEMDUMP_DELAY_S` | memory dump: cap per process (`0` turns it off), processes per capture, wait after the automatic run | `512` / `4` / `120` |
| `LLM_PROVIDER` | AI report draft: `anthropic`, `openai` (compatible server) or empty (off) | — |
| `LLM_URL` / `LLM_API_KEY` / `LLM_MODEL` | server (required for `openai`), key (required for `anthropic`) and model (default `claude-opus-5-5` on `anthropic`) | — |
| `LLM_TIMEOUT_S` / `LLM_DAILY_LIMIT` | wait for the model and drafts per analyst in 24 h | `180` / `30` |
| `COMPOSE_PROFILES` | `netcap` brings up `netcap`/`suricata`; the QEMU runner only needs `suricata` | — |
| `MIKROTIK_URL` / `MIKROTIK_USER` / `MIKROTIK_PASSWORD` | Optional RouterOS/TZSP capture; empty turns it off (not used by the QEMU runner) | — |
| `MIKROTIK_VERIFY_TLS` · `MIKROTIK_SNIFFER_INTERFACE` | `true` only if the CHR certificate is trusted; interface the sniffer listens on (empty: all) | `false` · — |
| `NETCAP_URL` / `NETCAP_TOKEN` / `NETCAP_STREAM_TARGET` | Optional RouterOS/TZSP capture: netcap service and this host's `IP:port` as the CHR sees it (not used by the QEMU runner) | — |
| `NETCAP_TZSP_PORT` · `NETCAP_TZSP_BIND` · `NETCAP_TZSP_SOURCES` | UDP port published on the host, host address it is published on (the one facing the CHR) and the IPs it accepts TZSP from (the CHR's; empty accepts any) | `37008` · `0.0.0.0` · — |
| `NETCAP_MAX_MB` / `NETCAP_TMPFS` | pcap ceiling per environment and the service's in-memory folder | `200` / `1g` |
| `SURICATA_URL` / `SURICATA_TOKEN` | Suricata over the pcap (ET Open); empty: only the pcap | — |
| `SURICATA_MAX_MB` / `SURICATA_TIMEOUT_S` | largest pcap read and ceiling of one reading | `256` / `600` |
| `SURICATA_REQUEST_TIMEOUT_S` | how long the API waits for a reading (above `SURICATA_TIMEOUT_S`) | `660` |
| `SURICATA_UPDATE_HOURS` | how often the ET Open rules are downloaded again (through `egress`) | `24` |
| `SURICATA_MEM_LIMIT` / `SURICATA_RECYCLE` | container memory; a new container for each reading | `2g` / `true` |
| `CAPTURE_RECYCLE` | a new container for each capture; `false` goes back to the long-lived process, which serves queued captures without swapping | `true` |
| `CAPTURE_CHROMIUM_SANDBOX` | Chromium's own sandbox in the capture; `false` only as an emergency exit on a host without user namespaces | `true` |
| `CLAMAV_IMAGE` | ClamAV container image, pinned by tag and digest (like the Postgres one; `node scripts/pin-images.mjs` checks and `--write` updates) | `clamav/clamav:1.5@sha256:…` |
| `COOKIE_SECURE` | `true` when served only over HTTPS; the session cookie becomes `__Host-dl_session` (whoever was logged in signs in again once) | `false` |
| `CAPTURE_EGRESS_SUBNET` | Fixed subnet of the capture's outbound network (`capture-egress`), so the host can route it through a VPN with source-based routing (`docs/implantacao.md`, step 3). Changing it requires `docker compose down` before `up` | `172.31.252.0/24` |
| `REAL_IP_FROM` | address nginx trusts for the client IP (`X-Forwarded-For`): the gateway of `DEEPLOOK_SUBNET`, which is how the host's cloudflared arrives. Change it with `DEEPLOOK_SUBNET`, or set the address of a containerized cloudflared | `172.31.250.1` |
| `DEEPLOOK_SUBNET` | Fixed subnet of the internal `deeplook` network, the only one from which the API accepts connections and the client IP (becomes the API's `TRUSTED_NETWORK`). Change it only if it collides with another host network, and run `docker compose down` before `up` to recreate the network | `172.31.250.0/24` |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `ADMIN_NAME` | Admin seeded on the first boot; change the password on first access. With the default password, its login is refused in production | — |
| `ALLOW_INSECURE_DEFAULTS` | `true`: starts even with the default `SESSION_SECRET`/`CAPTURE_TOKEN`/`CAPA_TOKEN`/`GHIDRA_TOKEN`/`UNPACK_TOKEN`/`OLETOOLS_TOKEN`/`NETCAP_TOKEN`/`SURICATA_TOKEN`, with the default database or MinIO password, and accepts the admin login with the default password (local demonstration only) | `false` |
| `MAX_UPLOAD_MB` | Maximum upload size | `200` |
| `MAX_UPLOAD_MEMORY_MB` | sum of the uploads under analysis in memory. An upload goes to disk while it arrives and only enters memory once complete; with no room, it waits its turn for up to 30 s and then responds 503 "try again shortly" | `600` |
| `MAX_UPLOAD_SPOOL_MB` | sum of the uploads still arriving, on disk (the API's `/tmp`); above it, 503. Each person takes at most half of it (beyond that, 429) | `2048` |
| `API_MEM_LIMIT` | memory limit of the API container | `4g` |
| `API_PIDS_LIMIT` | limit of processes and threads for the API (measured peak: 32, with sample and backup) | `256` |
| `WEB_MEM_LIMIT` | memory limit of the web container (nginx) | `256m` |
| `LOG_MAX_SIZE` · `LOG_MAX_FILE` | Docker log rotation, for all services: size of each file and how many are kept | `10m` · `3` |
| `UPLOAD_DAILY_LIMIT` | Uploads per regular user in the last 24 hours (file, link, each file of a `.zip`); analysts and admins have no limit; `0` turns it off | `20` |
| `MINIO_IMAGE` | MinIO-compatible image, pinned by digest (`.env.example` lists the alternatives) | `pgsty/silo@sha256:…` |
| `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD` | MinIO credentials | `deeplook` |
| `MINIO_CONSOLE_PORT` | Port (loopback) of the MinIO console on the host | `9001` |
| `S3_ENDPOINT` / `S3_REGION` / `S3_BUCKET` | Bucket used by the API | `http://minio:9000` |
| `S3_FORCE_PATH_STYLE` | the bucket goes in the URL path, not in the host name (what MinIO expects) | `true` |
| `S3_ACCESS_KEY` / `S3_SECRET_KEY` | API S3 credentials | = MinIO root |
| `WEB_PORT` | Port published on the host | `8080` |
| `SANDBOX_ENABLED` | Enables the sandbox (isolated VM on the QEMU runner) | `false` |
| `SANDBOX_MOCK` | In-memory runner simulator (development/tests only) | `false` |
| `SANDBOX_CONSOLE_ENABLED` | Enables the noVNC console (dedicated window) for the analyst | `true` |
| `QEMU_RUNNER_URL` | Runner URL as seen by the API | `http://qemu-runner:8006` |
| `QEMU_RUNNER_USER` / `QEMU_RUNNER_PASSWORD` | Runner credentials (the API logs in and derives the VNC ticket) | `deeplook` / — |
| `QEMU_RUNNER_TOKEN` | Token for the internal pcap endpoints; empty = the password | — |
| `QEMU_PROFILE` | Active hardware profile (`scripts/qemu-template/profiles/<id>.env`) | `dell-precision-5810` |
| `QEMU_NODE` / `QEMU_TEMPLATE_VMID` | Logical node and template VMID in the control API | `qemu` / `1000` |
| `QEMU_TEMPLATE_PATH` / `QEMU_TEMPLATE_VARS` | Template paths inside the runner (normally set by the bootstrap) | `/var/lib/deeplook/templates/...` |
| `QEMU_TEMPLATE_PATH` / `QEMU_TEMPLATE_VARS` | Template qcow2 and OVMF NVRAM inside the runner | `/var/lib/deeplook/templates/windows.qcow2` / `.../OVMF_VARS.fd` |
| `QEMU_DATA_DIR` | Host directory mounted at `/var/lib/deeplook` | `./data/qemu` |
| `QEMU_CPUS` / `QEMU_MEMORY_MB` / `QEMU_RUNNER_MEM_LIMIT` | vCPU, RAM per environment and container memory limit | `8` / `4096` / `24g` |
| `QEMU_CAPTURE` / `SANDBOX_CAPTURE_MODE` | pcap from QEMU's filter-dump (`auto`, `qemu`, `mikrotik`, `off`) | `true` / `auto` |
| `QEMU_EGRESS_PROXY` | Proxy for the sandbox's **real internet**; with `COMPOSE_PROFILES=sandbox-internet`, `http://sandbox-egress:3128` (`docs/qemu.md`, section 6). Empty = off | empty |
| `QEMU_EGRESS_DNS` | DNS server for the real internet, over TCP and through the proxy | `1.1.1.1:53` |
| `SANDBOX_EGRESS_SUBNET` | Fixed subnet for the sandbox's way out, so it can go through a VPN | `172.31.253.0/24` |
| `SANDBOX_EGRESS_BLOCKED_PORTS` | Ports refused on the way out (mail, spreading and brute force) | see `docker-compose.yml` |
| `QEMU_ALLOW_EGRESS` | Remove slirp `restrict=on` (default: no host/LAN/Internet from the guest) | `false` |
| `QEMU_UEFI` / `QEMU_TPM` | OVMF and swtpm (Windows 11) | `true` / `false` |
| `QEMU_CPU_MODEL` / `QEMU_CPU_FLAGS` / `QEMU_MACHINE` | QEMU CPU and machine options | `host` / `-hypervisor,kvm=off` / `q35` |
| `QEMU_MAC_PREFIX` / `QEMU_DISK_MODEL` | Real-looking MAC OUI and disk model | `B8:2A:72` / `Samsung SSD 870 EVO 500GB` |
| `QEMU_SANDBOX` / `QEMU_SMBIOS` / `QEMU_MAX_ISO_MB` | QEMU seccomp, extra `-smbios` args (`;` separated) and ISO upload limit | `true` / — / `1024` |
| `SANDBOX_TAG` | Tag of the runner VMs (used in cleanup) | `deeplook-sandbox` |
| `SANDBOX_TTL_MINUTES` | Lifetime of the environment before automatic disposal | `60` |
| `SANDBOX_MAX_ACTIVE` / `SANDBOX_MAX_PER_USER` | Limit of active environments (total / per analyst) | `4` / `2` |
| `SANDBOX_MOCK_VNC_URL` | (mock mode) test VNC to validate the console | — |
| `SANDBOX_ARTIFACT_INTERVAL_S` / `SANDBOX_ARTIFACT_MAX_SHOTS` | how often, in seconds, the screenshot and the process list are collected (`0` turns it off), and how many screenshots are kept per environment | `60` / `60` |

MinIO console (administration, loopback only): http://localhost:9001


### Secrets from files (`NAME_FILE`)

Each secret accepts `NAME_FILE` next to `NAME`: the value comes from the file (without the trailing
newline) and does not show up in `docker inspect` or `docker compose config`. It applies to
`DATABASE_URL`, `SESSION_SECRET`, `DATA_KEY`, `DATA_KEY_PREVIOUS`, `S3_ACCESS_KEY`,
`S3_SECRET_KEY`, `ADMIN_PASSWORD`, `LDAP_BIND_PASSWORD`, `QEMU_RUNNER_PASSWORD`, `MIKROTIK_PASSWORD`,
`BACKUP_SCHEDULE_PASSWORD`, `RESTORE_PASSWORD`, the service tokens (`CAPTURE_TOKEN`, `CAPA_TOKEN`,
`GHIDRA_TOKEN`, `UNPACK_TOKEN`, `OLETOOLS_TOKEN`, `NETCAP_TOKEN`, `SURICATA_TOKEN`) and the reputation keys. With both set, the file
wins. Postgres and MinIO already accept `POSTGRES_PASSWORD_FILE` and `MINIO_ROOT_PASSWORD_FILE` on
their own.

The default compose doesn't change; use a `compose.override.yaml`, for example:

```yaml
services:
  api:
    environment:
      SESSION_SECRET_FILE: /run/secrets/session_secret
    secrets: [session_secret]
secrets:
  session_secret:
    file: ./secrets/session_secret
```

Without Swarm, Docker Compose mounts the host file with the same owner and mode, and ignores `uid`,
`gid` and `mode`: the file must be readable by the container's user (the API runs as `node`, uid
1000). A missing or empty file stops startup, with the secret's name in the log. The main
protection is still `.env` with mode `600`.

---

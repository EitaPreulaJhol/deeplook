# Analysis sandbox

The QEMU/KVM sandbox: console, artifacts, Sigma, memory dumps and endpoints.

[← Back to the README](../README.md)

## Analysis sandbox (QEMU/KVM)

A sample becomes an **isolated VM per sample** on the **qemu-runner**: the runner creates a
**qcow2 overlay** of the Windows template, attaches the sample as a **read-only CD-ROM** (an
ISO9660 generated on the spot), starts QEMU/KVM, and the analyst opens the **noVNC console** in a
window of its own. When it ends — or the deadline passes — the VM and the overlay are destroyed and
the ISO is deleted. The runner controls QEMU directly and exposes the small control API used by the
rest of DeepLook.

```
Analyst -> POST /api/entries/:id/sandbox
              │
              ├─ 1. MinIO: downloads the sample
              ├─ 2. genisoimage: builds an ISO with only the sample (generic label)
              ├─ 3. runner: uploads the ISO (streaming multipart)
              ├─ 4. runner: qemu-img creates the overlay from the template (qcow2 backing file)
              ├─ 5. runner: config (name/tags + ide2=<iso>,media=cdrom)
              └─ 6. runner: starts QEMU/KVM -> status RUNNING (console released)
              └─ 7. guest: copies the sample to Downloads, ejects the CD and opens it
```

The runner handles **network capture** without MikroTik: QEMU's `-object filter-dump` writes one
pcap per environment; the API stores it in MinIO and Suricata reads it with the ET Open rules.

> 📖 Full step by step — KVM requirements, template build (Windows unattended, QGA and Sysmon),
> `.env`, validation, security and troubleshooting: **[`docs/qemu.md`](qemu.md)**.

### Why ISO (and not a shared folder)?

A shared folder (9p/virtio-fs) is visible to the guest and is another host interface in the attack
surface; the sample is also writable from the guest. DeepLook builds a real ISO9660 with
`genisoimage` and attaches it as a read-only CD-ROM, exactly as a downloaded file would arrive.
A `.exe` renamed to `.iso` does not mount; the ISO must be real.

### Console: how the noVNC window works

The runner implements `vncproxy`/`vncwebsocket`: it starts QEMU with a VNC server on a Unix socket
(never TCP), sets an ephemeral password and returns a ticket. The API proxies the WebSocket on the
backend and exposes only `/api/sandbox/<id>/console/ws` to the browser; the ticket never reaches
the front end. noVNC fetches the ephemeral password from
`GET /api/sandbox/:id/console/credentials` during the handshake.

**Console window:** the *Analysis* tab only manages the environment; the console opens in a
**separate window** (`/sandbox/entry/:id/console`, via `window.open`) with the **VM control
toolbar**: extend the deadline, capture the screen and discard the environment. The window is
reused by name (clicking again focuses the same window) and joins the console by itself when the VM
comes up. If the browser blocks the pop-up, the panel says how to allow it.

**Screen capture:** the "Capture screen" button reads the **noVNC canvas** in the browser; the API
also serves a server-side `GET /api/sandbox/:id/screenshot` from QMP `screendump` for reports and
evidence.

**Cursor:** as in a physical machine, the system cursor stays visible over the VM screen when the VM
sends no cursor of its own, or a transparent one.

### Preparing the template

The QEMU template is a **shut-down qcow2** with Windows, the analysis tools, the VirtIO serial
driver + `qemu-guest-agent` and (recommended) Sysmon. The repository has an unattended builder:

```bash
WIN_ISO=/path/to/windows.iso VIRTIO_ISO=/path/to/virtio-win.iso \
  ./scripts/qemu-template/build-windows.sh
# result: /tmp/winbuild/out/windows.qcow2 and OVMF_VARS.fd
```

Run the builder inside the `qemu-runner` image (see the [QEMU guide](qemu.md)) so the template
is installed with the same QEMU/firmware; copy both files to `data/qemu/templates/` (the runner mounts
`QEMU_DATA_DIR` there), start the stack and validate with `GET /api/sandbox/health`. The script installs the QGA from the VirtIO ISO, sets up
autologon, installs Sysmon and disables Windows Update/Defender sample submission. Details and
manual alternatives are in [`docs/qemu.md`](qemu.md).

### Current stealth state and limits

- The runner image builds **QEMU 11.1.4, SeaVGABIOS 1.17.0 and OVMF/EDK2 stable-202508** from source.
  QEMU gets the ACPI OEM IDs `DELL`/`CBX3` and no `QEMU0002`; SeaVGABIOS has neutral VBE/debug
  strings; OVMF has Dell firmware PCDs, a black boot logo and BGRT `DELL`/`CBX3`/`DELL`.
- `QEMU_CPU_FLAGS=-hypervisor,kvm=off` hides the CPUID hypervisor bit and the `KVMKVMKVM` leaf. The
  full Dell SMBIOS profile matches the Xeon E5-2667 v4 host; the MAC uses a Dell OUI.
- **VGA PCI ID is still `1234:1111`.** Intel/Matrox/NVIDIA IDs were tried with a matching VGA option
  ROM header and even a fresh Windows install; the guest stopped initializing the display. The
  option ROM strings are neutral, but the PCI ID is only fixable with a custom display driver or GPU
  passthrough.
- **Timing/KVM exits are still detectable.** `rdtsc` around `cpuid` measures ~2,300 cycles in the
  guest (native host ~104; plain `rdtsc` ~18-21). `+invtsc`, `-pmu` and `kernel_irqchip=on` did not
  change the median. See [the QEMU guide](qemu.md#92-pafish-baseline-windows-10-ltsc-2021).
- **Pafish baseline:** QEMU, Bochs, VirtualBox, VMware, Sandboxie and Wine checks pass; RDTSC,
  mouse/dialog (headless) and uptime are traced. `al-khaser` is kept out of the analysis template;
  run it in a separate validation VM from the interactive console for a complete baseline.

### Environment artifacts

While the environment runs, the API keeps every `SANDBOX_ARTIFACT_INTERVAL_S` (default 60 s; `0` turns it
off) a **screenshot** of the VM and the **process list**, and takes a last collection on closing. They
stay with the sample after the VM is destroyed, for any analyst, in the **Análise** tab: the thumbnails
with the time and the **processes that appeared** since the first listing, with the parent process and the
command line (the sample running, the PowerShell it opened).

- **Screenshot:** through QMP `screendump` (PNG) and, if the VM display is busy, through the VNC
  console: the API does what noVNC does, asks for one frame and closes, sending no keyboard or mouse and
  without dropping whoever is on the console. Up to `SANDBOX_ARTIFACT_MAX_SHOTS` per environment (default
  60): the first and the most recent. They go to MinIO, are in the backup and leave with the sample when
  the trash is emptied.
- **Processes:** through the `qemu-guest-agent` the template already requires: on Windows,
  `Get-CimInstance Win32_Process` (with the command line); on Linux, `ps`. It is what the VM's own system
  reports, and malware can hide processes. Without the agent, only the screenshots remain, and the
  reason shows on screen.
- **Sysmon (optional):** on a Windows template with Sysmon installed (step in the
  [QEMU guide](qemu.md)), each collection reads through the same agent
  the **new** events of the `Microsoft-Windows-Sysmon/Operational` channel (from the last one stored, up
  to 2000 per read and 20,000 per environment): processes (1), connections (3), files created (11),
  registry (12 to 14) and DNS (22), plus injection into other processes (8, 10 and 25). That way the sample's late behavior does not fall outside the cap of
  one read. The screen shows the **process tree**, the lists and the **run timeline**: processes,
  network, DNS, files and registry in a single sequence, with the environment markers (up, sample
  opened, screenshots, end). By default it shows only the sample and what it opened (the tree through
  Sysmon's `ParentProcessGuid`, starting at the process with the file name); "Everything" includes the
  Windows noise. Times come in the API clock (the isolated VM does not sync its time). Domains and
  public IPs go into the report's suggested IOCs. Without Sysmon, or on a Linux guest, nothing changes,
  and the reason shows on screen.
- **What the sample did:** the first block of the run turns the Sysmon events into sentences ("deletes
  Windows backups", "sets itself to start with Windows"), most serious first. Each one opens the events
  that prove it and points to the MITRE ATT&CK technique. Below, the run's **ATT&CK matrix** combines
  these behaviors with the Sigma rules. The sentences also go into the printed sheet and the Markdown.
  Limits: only what Sysmon records counts, and it does not record file reads (a stealer that reads the
  browser vault without copying it does not show up). An empty list does not mean the sample is harmless.
- **Processes linked to the sample:** the parent-child tree is not enough, because malware often steps
  out of it. These also count as the sample's, each with the reason on screen:
  - a process that **received a remote thread** from it (event 8), only from the injection onwards;
  - whoever **runs a file it wrote** (event 11), no matter which process opened it;
  - the **command it scheduled, registered as a service or asked WMI for** (`schtasks`, `sc`, `wmic`...),
    when Windows opens it;
  - what **WMI** (`WmiPrvSE.exe`) opens after it started, and the **Windows Installer** service that
    handles an `.msi`.

  This applies to the timeline, Sigma, the risk score, the search, the comparison and the memory dump.
  It is a deduction from what Sysmon records: for WMI, for example, Sysmon does not say who asked.
- **Previous runs:** every environment the sample had stays in the section, collapsed, with its own
  screenshots, processes, Sysmon, timeline and capture (running again does not hide the previous one).
- **Compare runs:** with two or more runs, the **Compare runs** block shows, for two of them (the
  current one is among the choices), what only one did and what both did: processes, injection, DNS queries,
  network destinations, files created, registry, Sigma detections and Suricata alerts. Before
  comparing, the API removes what changes for no reason between runs: PIDs, GUIDs, the user's
  profile and SID (`HKU\S-1-5-21-…` becomes `HKCU`), `%TEMP%`/`%APPDATA%` and temporary names
  (`tmp1A2B.tmp`). By default the comparison only uses the sample and what it started, and
  **Everything** includes Windows. It shows what the sample does differently with and without
  network, with another wait time or on another template.
- **Off screen:** the timeline exports as **CSV** or **JSON** with the screen's filters (the CSV opens
  in Excel with accents, and anything that would become a formula gets an apostrophe). For analysts,
  the **printed record** and the **reports' Markdown** carry the latest run's summary: when, who, the
  automatic run, Sysmon, the sample's processes and, without repeats, DNS, connections, files and
  registry. Console and credentials never go in.
- **Network traffic:** with the QEMU runner, `-object filter-dump` records one pcap per environment
  from boot. On closing, the pcap goes to MinIO and **Suricata** reads it with the **ET Open** rules
  (downloaded through the controlled way out, once a day). The "Network traffic" section shows the
  alerts, DNS queries, HTTP requests, TLS connections (with **JA4**, **JA3** and **JA3S**), the **bytes sent and
  received per destination**, the **files transferred** in the clear, with the SHA-256 of those that
  arrived whole (up to 64 MB), and the pcap download (recorded in the audit log). Each row says **which
  process** in the VM made the connection, matching the destination with Sysmon events 3 and 22 ("—"
  when it did not record it). Older analyses do not have these new fields; domains and IPs go into the suggested IOCs, and an alert adds to the risk score. Enable it
  with `QEMU_CAPTURE=true` and `SANDBOX_CAPTURE_MODE=qemu` (or `auto`); `SURICATA_URL`/`SURICATA_TOKEN`
  turn the IDS on. The optional RouterOS/TZSP path uses `COMPOSE_PROFILES=netcap` and the
  `MIKROTIK_*`/`NETCAP_*` variables; none of that is needed with QEMU's filter-dump. The pcap holds
  the sample traffic, including what it downloaded: the backup with the files takes it along.

### Sigma rules over Sysmon

With Sysmon in the template, each collection runs the **new** events through the
[SigmaHQ](https://github.com/SigmaHQ/sigma) Sigma rules, in four collections:

| Collection | Source in the release | Status |
|---|---|---|
| Core | `sigma_core+.zip`: critical, high and medium levels | on |
| Linux | the Linux rules of the same zip, for Linux and Android VMs | on |
| Emerging threats | `sigma_emerging_threats_addon.zip`, without the experimental rules | on |
| Threat hunting | the `rules-threat-hunting` folder at the same tag, without the experimental rules | off; turn on rule by rule |

SigmaHQ says the threat hunting rules are not meant for alerting, so they come turned off. Only the
Windows and Linux rules that Sysmon covers are included: process
creation, network, files, registry, DNS, image load, remote threads, process access, pipes, WMI,
drivers and deleted files. For these rules, the Sysmon read also brings events 6 to 10, 15, 17 to 21,
23, 25 and 26. The summary and the timeline keep the usual five kinds.

- **Where it shows:** each run's **Sigma detections** block shows the level, the rule, the ATT&CK
  techniques (links to the filtered Global history), the process, how many times it matched and
  when. Opening a row shows the description, the matching event, the known false positives and the
  link to the rule at the version in use. By default only the sample's processes and the ones it
  started are shown, through the same tree as the timeline. **Everything** also shows what matched
  in the rest of Windows.
- **Risk score:** only detections on the sample's processes count. Critical is worth 40, high 30 and
  medium 15, plus 5 for each extra rule, capped at 50.
- **Evaluation:** each event is evaluated only once. **Evaluate again** redoes the run from scratch.
  When the rules change (another vendored release), the API evaluates every stored environment
  again at startup, in the background.
- **Evaluator:** it lives in the API itself (`src/lib/sigma.ts`), with no new service. It covers:
  - the modifiers `contains`, `startswith`, `endswith`, `all`, `re`, `base64`, `base64offset`,
    `wide`, `windash`, `cidr`, `exists`, `gt`/`gte`/`lt`/`lte`, `cased` and `fieldref`;
  - the `null` value;
  - conditions with `and`, `or`, `not`, parentheses, `1 of`/`all of` and `them`.

  `keywords`, aggregations and correlations are not supported. A rule that needs them is left out,
  and the reason goes to the manifest.
- **Updating the rules:**
  1. Download the release's `sigma_core+.zip` and `sigma_emerging_threats_addon.zip` and extract
     them. Check out the same tag of the repository (a sparse checkout of `rules-threat-hunting` is
     enough); its `LICENSE` is the one used.
  2. Run `node --import tsx scripts/vendor-sigma.mjs <tag> <LICENSE> <core+> <emerging threats> <repo>`
     in `apps/api`.
  3. The script writes `apps/api/sigma/sigmahq/`, `sigmahq-et/`, `sigmahq-hunting/` and
     `manifest.json` (version, collections, counts and exclusions).

  The rules are under **DRL 1.1**, and each rule's name and link are shown on screen.

#### Team rules and the catalog (Navigator › Sigma rules)

Analysts and administrators maintain the team's own rules and choose which SigmaHQ rules apply in
the environment:
- **Team rule:** the rule's YAML, with **Validate** (the same evaluator as the detections says what
  it understood: title, level, Sysmon events and techniques, or why it does not compile) and **Test
  on a run**. The test shows how many events matched and the first 20, with the process and whether
  it belongs to the sample, and stores nothing. The YAML `title` is the rule name, and `id` is
  required.
- **On save, turning on or off:** the rule's detections are redone in the background on every stored
  run, and the list shows "evaluating". Nothing is counted twice: each run is redone with the
  collection locked, and events not evaluated yet go through the rule in the normal collection.
  Turning off or deleting removes its detections from every run.
- **SigmaHQ catalog:** search by title, id, path or technique, filter by level, collection and on or
  off, and how many runs each rule fired on. **Turning off** a rule that only makes noise in the environment
  removes its detections from every run. **Turning it back on** redoes them.
- **On the run:** a team rule's detection shows "team rule" and leads to the editor, instead of the
  GitHub link. It weighs on the risk by level, like the others.
- **Audit:** create, change (including turning on and off, SigmaHQ ones too) and delete.

### Search across sandbox events

**Navigator › Sandbox search** looks through the Sysmon events of **every** stored run: who ran a
command, wrote a path, looked up a domain or loaded a DLL. It is for analysts and administrators
only.
- **Filters** (they stay in the page address):
  - the field: any, process, command line, file, registry, network, DNS, hash, loaded DLL or pipe;
  - the operator: contains, equals, starts with, ends with or regular expression (Postgres's,
    case-insensitive, up to 200 characters);
  - the event type, the period of the runs and the processes (all or only the sample's).
- **Result per run**, most recent first: the sample, when it ran, how many events matched and the
  first three. **Show the events** opens the paginated list of those that matched. **Open the run**
  leads to the sample record with that run open.
- **Only the sample** uses the same process tree as the timeline, built for each run. Runs with no
  sample event are dropped before the page is built.
- **Limits:** the 300 most recent matching runs (the screen warns when it is reached) and 15 s per
  query. An invalid regex or a search that is too slow come back with the reason. The CSV carries up
  to 10 thousand events.
- **From the timeline:** hovering over an event, **search in other runs** opens the search with that
  event's process, destination, DNS query, file or key.
- **Performance:** a trigram index (`pg_trgm`) on the event text serves the text operators. With
  500 thousand events across a thousand runs, the search takes about 4 ms with the index, against
  0.25 to 2.6 s without it. Regular expressions do not use the index. If the database user cannot
  create the extension, the migration goes on without the index and the search still works, only
  slower.

### Memory dump of the sample processes

The API has no host path to the VM memory: the runner does not expose `pmemsave`. Instead, the dump
covers the **sample processes**, inside the clone, through the same agent as Sysmon (QGA):

1. **Processes:** they come from the sample tree in Sysmon and are checked alive in the agent's
   list, by name and by parent process. Windows reuses PIDs: in the real test, a `conhost` that had
   belonged to the sample was already the agent's own console. `conhost.exe` is never dumped.
   Processes it injected code into are dumped too, except the critical Windows ones (`lsass.exe`,
   `csrss.exe`...).
2. **Dump:** `MiniDumpWriteDump` with the full memory and the region information, compressed with
   gzip under `%TEMP%`.
3. **Transfer:** the gzip is read in 768 KB chunks (Base64 in the agent output; at 2 MB the Windows
   qemu-ga crashes), checked by SHA-256, stored in MinIO and deleted from the VM.

The `extract` service then reads the minidump:

- the **private executable regions** (code that did not come from a file on disk), with the
  protection, entropy and first bytes;
- the **PEs inside them** (unpacked or injected), realigned to file layout. Each one becomes a
  **child sample** and goes through YARA, capa, emulation and configuration like any upload;
- the **URLs** in private memory;
- **family configuration** in the regions (the CAPE rules and extractors).

**How to request it:**

- in the opening dialog, the **Capture the sample memory after running it** box (together with the
  automatic run) schedules the capture `SANDBOX_MEMDUMP_DELAY_S` (default 120 s) after the sample
  runs. In the first 15 minutes, if it injects code into another process (Sysmon 8 and 25), the target is
  dumped right away, without waiting for the scheduled one. If the sample ends, Windows itself leaves a full
  dump of its last moment (the *silent process exit* feature, for programs), and DeepLook picks it up: a
  loader that runs for two seconds no longer escapes. The sample could find that setting in the registry;
- with the environment up, the **Capture memory now** button in the **Memory of the sample
  processes** block.

The block shows each dump (process, size, suspicious regions, child samples and URLs) and the
`.dmp.gz` link. The download goes to the audit log. Caps: `SANDBOX_MEMDUMP_MAX_MB` (default 512 MB per
process; `0` turns it off) and `SANDBOX_MEMDUMP_MAX_PROCESSES` (default 4). In the real test, the dump
of a small process took about 20 s (11 MB, 4 MB with gzip). Volatility 3 does not read minidumps: the
region search is `malfind`'s, done on the dump itself.

### Automatic sandbox on upload

In **Administration › Settings**, the admin can send everything that is uploaded to the sandbox. It is off
by default. Each sample goes into a queue and runs by itself, with a simulated user and a memory dump, on
the default network (never the real internet); by the time the analyst opens the entry, the behaviour is
already there.

- **What goes in:** programs (including those uploaded without an extension or with another one, by their
  content), scripts and shortcuts and, if checked, documents. E-mail attachments go in too. Child samples
  from the sandbox itself and from the unpacker do not.
- **How long it lasts:** the chosen minutes, counted from when the sample opens. Then the environment ends.
- **Slots:** how many automatic environments at the same time, within `SANDBOX_MAX_ACTIVE`; the rest is
  left for the analysts. With the runner down, the queue waits.
- **Windows versions:** with more than one Windows template on the runner, check the ones each sample goes
  through; it runs once on each, one after the other, and the runs can be compared. Linux and Android samples
  go to their own template.
- The same file does not run twice on the same template. Any analyst can operate an automatic environment.

### Simulated user

Installers and documents wait for someone. With **"Simulate a user"** (checked by default in the automatic
run), the runner moves the VM's mouse from the outside, as a USB device, and a helper in the user's session
presses the buttons that make the sample go on: "Next", "I agree", "Install", "Run anyway", "Enable
content"... Never "Cancel", "No" or "Uninstall". The clicks are recorded, with the window. While someone has
the console open, the simulated mouse stops.

The helper is a hidden PowerShell in the VM: a sample that lists processes may see it.

### Scripts as they ran

Before the sample, DeepLook turns on two of Windows' own logs in the VM: PowerShell's script blocks (event
4104) and AMSI, which Office macros, VBScript, JScript, PowerShell and .NET assemblies loaded from memory go
through. So the analyst reads the script **after** the outer obfuscation is gone, with the risk, the
findings and the URLs (which go into the suggested IOCs). A whole .NET assembly becomes a child sample. The
template does not change. `SANDBOX_SCRIPTS=false` turns it off.

A sample that disables AMSI or PowerShell logging stops showing up here from then on (the attempt usually
shows up, and becomes a behaviour). AMSI keeps up to 64 KB per event.

### Process tree

The first thing to read after the behaviours: who opened whom, starting from the sample, with the colour of
the worst finding in each process. What was linked by injection, a scheduled task, WMI or a dropped file comes
in too, with the reason. Clicking a process opens its card: command line, user, integrity, folder, SHA-256,
findings and everything it did (network, DNS, files created and deleted, registry, unsigned modules, pipes).

### Links

A sample of the **link** type opens in the browser of a Windows VM: **"Open isolated environment"** in the
toolbar. It runs by itself; the dialog picks the browser (Edge, Chrome, Firefox or Internet Explorer, among
those installed in the template). To see the actual page, choose the real internet: on the simulated one, every
address answers a generic page. What the page downloads is recovered as a child sample.

### Victim's country

Some malware only acts in one country, and some gives up in others. In the dialog, **"Victim's country"** changes
the language, keyboard, region and time zone before the sample opens. The display language of Windows is still the
template's. On Android, the system restarts in the chosen language.

### Files for a running VM

**"Send a file to the VM"**, in the panel with the environment up, puts a file (up to 100 MB) on the VM desktop, or
in `/tmp` on Linux: the password of an archive, a decoy document, a second sample. It is recorded in the sample
history with the SHA-256.

### Screen recording

The runner records the VM screen: one frame per change, at most one every `QEMU_RECORD_EVERY_S` (2 seconds). After
the environment ends, **"Screen recording"** plays it, with the time of each frame; idle stretches go by quickly.
It covers the whole run: when it fills up (`QEMU_RECORD_MAX_FRAMES`, `QEMU_RECORD_MAX_MB`), half of the frames go
and the interval doubles.

### Full report and API

**"Report (JSON)"** downloads everything about a run in one file: score and reasons, malware family and
configuration, each event with its time and process, memory dumps, the addresses of the pcap and recording, behaviours, ATT&CK, Sigma, Suricata, process tree,
network with the opened content, API calls, scripts, mutexes and dropped files. With an API token of an analyst,
a SOAR can open the environment (`POST /api/entries/:id/sandbox`), follow the runs and read the report
(`GET /api/sandbox/:id/report`); see `GET /api/openapi.json`.

### API calls (experimental)

With **"Record API calls"** in the dialog (unchecked by default), DeepLook opens the sample with a monitor
loaded into it. The panel then shows what the other sources do not:

- the data **before encryption** and after decryption, with the key, when the sample uses the Windows
  cryptography;
- browser password stores and cryptocurrency wallets that were opened **for reading**;
- mutexes, keyboard, clipboard and screen, checks for a virtual machine, a debugger or the language;
- which calls came from **code that exists only in memory** (unpacked or injected).

It follows the child processes, in 32 and 64 bits. Repeated calls share one line, and each function has a cap
of lines per process, with the total. The text shows the first 512 bytes of each buffer.

- **It can be noticed:** the monitor is a DLL inside the sample, and changes the start of the Windows
  functions it watches. A sample that checks this may behave differently: run it without the monitor too.
- It does not see a sample that calls the kernel directly, nor cryptography the sample carries in its own code.
- It covers programs, DLLs and scripts. Installers (`.msi`), documents and shortcuts open as usual, without it.
- The source is in `apps/api/apimon`, built along with the API image.

### Linux samples

ELF programs and shell scripts run in a **Linux VM**. The template is built once, on the server, without any
ISO (Ubuntu 24.04 and its packages come from the official repositories):

```bash
./scripts/sandbox-linux.sh
```

From then on, DeepLook picks the template by the sample; the dialog lets you change it. Without a Linux
template, opening a Linux sample is refused with the reason. The Windows template is not touched.

- The sample runs as `root`, from `/tmp`. Programs for **ARM and MIPS**, common in router malware, run
  through emulation, without the libraries of those architectures: static ones work.
- The process tree, timeline, network (with TLS opened for programs that use the system's certificates), written files,
  Sigma, comparison, restart and automatic sandbox work as on Windows. The events come from Sysmon for Linux
  and from the kernel audit, which adds connections and processes that split without running another program, as every daemon
  does.
- Behaviours of its own: cron, systemd, `authorized_keys`, `ld.so.preload`, kernel modules, reverse shell,
  password reading, firewall turned off, competitors killed, hidden files in temporary folders, and others.
- Only on Windows: memory dump, simulated user, API calls, and scripts as they ran.

### Android samples

APKs (and `.xapk`/`.apks` packages) run in an **Android 12 VM** (BlissOS, for x86, with ARM translation). The template is
built once, on the server; it downloads about 2 GB:

```bash
./scripts/sandbox-android.sh
```

- The app is installed with its permissions granted, including drawing over other apps, and opens by itself. With no
  icon, it receives the "device started" notice.
- **What the app asks for:** SMS sent and read, contacts, location, camera, screens over other apps, accessibility,
  device administrator, code loaded from outside, hidden icon, and data before encryption. The app starts paused, and only
  goes on when the hooks (Frida) are in place; it may notice them.
- The process tree, network with TLS opened (the sandbox CA goes among the system ones; an app that pins its certificate
  refuses it), files written, simulated user, restart and Sigma work as on the other systems.
- The first run of the template checks what the analysis depends on, and stops with the reason if something is missing.
- An app that requires Google services or checks the device's integrity may refuse to run.

### Windows restart

**"Restart Windows during the analysis"** in the dialog, or the button in the panel with the environment up,
shows what the sample left to run by itself: Run key, task, service or Startup folder. The restart asked for
in the dialog happens `SANDBOX_REBOOT_DELAY_S` (default 240) after the run, and never before the memory dump
and the file recovery. It needs automatic logon in the template.

### VM network

The start dialog lets you pick the environment's network:

| Mode | What happens | What leaves the server |
|---|---|---|
| **Isolated** | Nothing answers | Nothing |
| **Simulated internet** (default, `SANDBOX_NETWORK`) | DeepLook answers in place of the servers: DNS, HTTP, HTTPS, SMTP, FTP, NTP and ping | Nothing |
| **Real internet** | TCP connections go out through a dedicated proxy; it only exists if the admin turns it on ([`docs/qemu.md`](qemu.md), section 6) | The sample's traffic |

This is done by a gateway the runner starts for each VM (`apps/qemu-runner/gateway`), with no privileges
at all: it receives the Ethernet frames from QEMU and terminates the connections right there.

- **The VM's network conversations:** every DNS query, HTTP request with headers and body, e-mail
  (account, password, recipients and message), FTP login and upload, and connection in a protocol of its
  own, with the process responsible when Sysmon recorded it. Bodies show the first 8 KB, the size and the
  SHA-256.
- **TLS opened:** each environment has its own CA, which DeepLook installs in the VM before the sample
  and which dies with it. A program that checks the certificate (*pinning*) refuses the first
  connection; on the real internet, the next ones to the same destination go through unopened. The
  **"Download the TLS keys"** link gives the file that lets Wireshark open the pcap.
- **Downloaded files** on the real internet (programs, scripts, packages) become child samples, along
  with the written ones, even if the sample never writes them to disk.
- **Simulated addresses:** on the simulated internet, each name gets an address from `198.18.0.0/15`, a
  range reserved for tests. They do not go into the suggested IOCs; the names do. The public IP the
  sample finds out is `203.0.113.47`.
- **On the real internet**, mail is always answered by the simulator (no spam goes out), and SSH, Telnet,
  SMB, RDP, WinRM, VNC and databases are refused, as are the internal network and cloud metadata. Only
  TCP and DNS go out: QUIC falls back to HTTPS, and other UDP is noted as blocked. There are caps per
  environment: 50 MB sent, 1 GB received, 200 simultaneous connections and 600 new ones per minute.

With TLS opened, the certificate and the JA3S that Suricata reads from the pcap are the gateway's, so the
screen does not show them; the real server's certificate appears in the conversation. IPv4 only.

### Files written by the sample

The second stage often exists only inside the VM, which is destroyed at the end. DeepLook recovers the
files the sample wrote (Sysmon event 11) and creates a **child sample** with each one, which goes through
the same analysis as any upload. This happens once, `SANDBOX_MEMDUMP_DELAY_S` after the automatic run
(and after the memory dump), and when the analyst clicks **"Recover files now"**. Programs and scripts
come first, then packages and macro documents, then data files, up to `SANDBOX_DROPPED_MAX_FILES`
(default 10) of `SANDBOX_DROPPED_MAX_MB` (default 32 MB). What it had already deleted, what is a copy of
itself and what the VM did not allow reading show up with the reason. It needs Sysmon in the template.

### Automatic sample run

The environment opens through the **"Open isolated environment"** button in the sample toolbar
(analysts, file present, no active environment). It shows a dialog with the launch options and the
**"Start environment"** button, which opens the console window and goes to the Analysis tab; an error
(such as the environment limit) shows in the dialog itself. With an active environment, the same spot
in the toolbar becomes **"Open console"** (up) or **"Go to the environment"** (starting or ending). The
console window's "Open a new environment" uses the same dialog, and the window itself then shows the
new environment. The dialog also picks the **duration** (from 15 min up to `SANDBOX_TTL_MINUTES`, the
default; the panel can still extend it) and, with network capture configured, whether **this
environment** records the traffic (checked by default). The dialog's **"Run the sample automatically"**
box (remembered in the browser)
asks DeepLook to run the sample on its own, for a quick analysis: open, wait and read the artifacts.
After Windows starts and Sysmon is running, the API, through the `qemu-guest-agent`, copies the
sample from the CD to the logged-in user's `Downloads`, ejects the CD and opens it **in that user's
session**, through an interactive scheduled task: it shows in the console and in the screenshots,
as if the analyst had opened it. The sample is opened by its Windows association; `.ps1` runs through
PowerShell, `.msi` through `msiexec` and `.dll` through `rundll32`, calling the **function** picked in
the dialog (its name or `#ordinal`; the first one if none is picked). The dialog also takes
command-line **arguments**, for a program that only acts with `/install` or a password; with them, the
file is opened directly instead of through `explorer.exe`. The panel shows the state (waiting, run at HH:MM in whose
session, or the failure with the reason), and the sample history records the run and who asked for
it.

- Without Sysmon in the template, the sample runs after a 3-minute wait, and the panel warns that the
  process tree, network and DNS were not recorded.
- With no user logged in to the VM, the request fails instead of running as SYSTEM; set up automatic
  logon in the template ([QEMU guide](qemu.md)).
- If the agent doesn't answer within 10 minutes, it gives up with the reason.
- Before opening the sample, the user's console becomes the classic one (`conhost`) in that disposable
  VM (the template does not change). On Windows 11, a program's console goes to Windows Terminal, and
  the handoff right after the launcher's sometimes got lost: the sample stalled before its first
  instruction, and Sysmon only showed Windows noise (seen in a real QEMU run).
- The artifacts (screenshots, processes, Sysmon, capture) stay in the environment section after it
  ends, also when the file was purged by retention or the sandbox is turned off.
- With the sample keeping the VM busy, the agent is slow, and the runner/QGA gives up after about 10 s
  ("got timeout"). The reads (processes, Sysmon, progress) retry within their own deadline instead of losing
  the collection; the request that runs the sample is not retried (it would run twice), and the
  failure says to check in the console.
- The reference process list is taken before the sample (a collection right then, if there is none
  yet): "processes that appeared" compares against it.

### Limits, TTL and cleanup

- `SANDBOX_MAX_ACTIVE` / `SANDBOX_MAX_PER_USER` limit how many environments exist.
- `SANDBOX_TTL_MINUTES` sets the deadline; the **reaper** runs every minute and ends
  whatever has expired.
- On boot the API marks interrupted provisionings as failed and removes the orphan VMs and ISOs **it
  created**: each installation keeps an identifier in its database, which goes into the `dl-<id>` tag
  of the VMs (besides `SANDBOX_TAG`) and into the ISO names (`deeplook-<id>-*`). With the QEMU runner
  the VM is an overlay directory plus a process; the runner state (`data/qemu/state.json`) and the
  active VMIDs are reconciled with the database. Two installations on the same runner/host do not
  delete each other's environments; what belongs to another one (or predates the mark) stays and
  shows in the log. A backup restored on another server takes the identifier along.
- `GET /api/sandbox/health` (admin) shows the diagnostics: runner reachable, template, ISO storage,
  console credentials and configured limits. The template is never written; overlays and ISOs are
  discarded at the end.

### Compared with a large commercial sandbox

What ANY.RUN lists in its plans (December 2026), next to what DeepLook has:

| Topic | DeepLook |
|---|---|
| Systems | Windows 10 (template built from your ISO, with your licence; Windows 11 with a template you prepare), Linux (Ubuntu, with ARM and MIPS programs emulated) and Android 12. **No** Windows 7, macOS, or a real ARM machine |
| Interactive access, extended time, restart, files sent to the VM | yes |
| Simulated user | yes, on Windows and Android |
| Links in a browser | yes: Edge, Chrome, Firefox and Internet Explorer, among those installed |
| Process tree, command lines, registry, files, modules, pipes | yes (Sysmon) |
| Scripts after the obfuscation is gone | yes (event 4104 and AMSI), on Windows |
| API calls, keys and data before encryption | yes, on Windows and Android; a sample can notice it |
| Network: HTTPS content, pcap, keys, IDS rules | yes (own CA, Suricata) |
| ATT&CK, Sigma, YARA, malware configuration (CAPE) | yes |
| Memory dump, files written, screen recording | yes; the dump only on Windows: scheduled, on injection and when the sample ends |
| Automatic analysis on upload | yes, on each Windows version you choose |
| Country and language of the victim | yes, inside the VM; the traffic leaves through **your** egress, with no residential proxy or exit by country |
| JSON report and API | yes |
| Private analyses | always: nothing leaves your server |
| Threat intelligence from millions of public analyses | **no**: only your samples and the feeds you turn on |
| Opening in seconds | depends on your server: each environment boots the system |

**How this was checked.** The behaviours named in 33 public ANY.RUN reports (ransomware, stealers, RATs, macros
and Linux) were compared with DeepLook's, and the ones that recurred and were missing were added. Still not
named here: the family that a network signature points to (the Suricata alert shows it), the country and network
owner (ASN) of each destination, and small steps of a script, which DeepLook shows as the script itself. The fields
of their JSON report, published in the Cortex XSOAR integration, were also checked one by one. Ours lacks: the exit
code of a process, the country, ASN, JARM and reputation of each connection, debug output, COM objects by name, and the
list of programs and updates in the VM. The same sample was not run on both services.

### Endpoints

| Method | Route | Function |
|---|---|---|
| GET | `/api/sandbox/health` | Integration diagnostics (admin) |
| GET | `/api/entries/:id/hex` | File bytes (`offset`, `length` up to 4 KB), in base64 (analysts) |
| GET | `/api/entries/:id/hex/search` | Search the whole file (`q`, `kind=text\|bytes`): up to 200 positions |
| GET | `/api/entries/:id/sandbox` | Active session of the sample (used in the panel) |
| POST | `/api/entries/:id/sandbox` | Opens the environment (analyst); `{"autoRun":true}` runs the sample by itself, with optional `args` and `dllExport`, `interact` simulates a user, `apiMonitor` records the API calls and `reboot` restarts the VM halfway through, `network` (`isolated`, `fake` or `internet`) picks the network and `{"tlsInspect":false}` leaves TLS closed on the real internet, `minutes` (5 up to `SANDBOX_TTL_MINUTES`) sets the duration and `{"capture":false}` turns network capture off |
| GET | `/api/sandbox` | Lists environments (`?active=true`, `?scope=all` for admin) |
| GET | `/api/sandbox/:id` | Details + current VM state (panel polling) |
| POST | `/api/sandbox/:id/extend` | Extends the deadline |
| POST | `/api/sandbox/:id/power` | Turns the VM on/off (`{"action":"on"\|"off"}`) |
| DELETE | `/api/sandbox/:id` | Discards (destroys the VM and deletes the ISO) |
| GET | `/api/sandbox/:id/console` | Path of the console WebSocket |
| GET | `/api/sandbox/:id/console/credentials` | Ephemeral console password (VNC auth in the handshake) |
| GET | `/api/sandbox/:id/console/ws` | WebSocket (authenticated proxy to the runner) |
| GET | `/api/sandbox/:id/screenshot` | Screen capture (PNG) from QMP `screendump`; the panel can also capture the noVNC canvas |
| GET | `/api/sandbox/:id/scripts` | Scripts as they ran; `/scripts/:id` downloads the whole text |
| GET | `/api/sandbox/:id/api-calls` | API calls (`?categories=crypto,mutex&memory=true&page=1`) |
| POST | `/api/sandbox/:id/reboot` | Restarts the VM's system |
| GET/PUT | `/api/admin/sandbox-auto` | Automatic sandbox on upload (admin) |
| GET | `/api/sandbox/:id/network` | Network conversations (`?kinds=http,dns&page=1`) |
| GET | `/api/sandbox/:id/network/keys` | TLS keys (SSLKEYLOGFILE), after the environment ends |
| GET/POST | `/api/sandbox/:id/dropped` | Files the sample wrote: the list and, with the environment up, recovery now |
| GET | `/api/sandbox/:id/behavior` | What the sample did, with the evidence, and the ATT&CK matrix |
| GET | `/api/sandbox/:id/artifacts` | Environment artifacts: screenshots, processes, Sysmon, network traffic and Suricata |
| GET | `/api/sandbox/:id/timeline` | Sysmon timeline (`scope=sample\|all`, `kinds`, `page`) and the environment markers |
| GET | `/api/sandbox/:id/timeline/export` | The whole timeline as a download (`format=csv\|json`, `scope`, `kinds`) |
| GET | `/api/sandbox/:id/sigma` | Sigma detections in the run (rule, level, ATT&CK, process, whether it is the sample's) |
| POST | `/api/sandbox/:id/sigma/reevaluate` | Evaluates the run's events again from scratch |
| GET/POST | `/api/sigma/rules` | Team Sigma rules (list, with the runs they fired on) and create |
| PATCH/DELETE | `/api/sigma/rules/:id` | Edit, turn on/off (`{ enabled }`) and delete a team rule |
| POST | `/api/sigma/validate` | Compiles the YAML without saving |
| POST | `/api/sigma/test` | Tests the YAML on a run (`sessionId`), storing nothing |
| GET | `/api/sigma/catalog` | SigmaHQ rules (`q`, `level`, `state=all\|on\|off`, `page`) |
| PATCH | `/api/sigma/catalog/:ruleId` | Turns a SigmaHQ rule on or off |
| GET | `/api/sandbox/hunt` | Search across every run's events (`field`, `op`, `value`, `kind`, `scope`, `from`, `to`, `offset`) |
| GET | `/api/sandbox/hunt/:sessionId` | The matching events of one run (the same filters and `page`) |
| GET | `/api/sandbox/hunt/export` | The result as CSV (up to 10 thousand events) |
| GET | `/api/sandbox/:id/compare/:other` | Diff between two runs of the same sample (`scope=sample\|all`) |
| GET | `/api/sandbox/:id/memory` | Memory dumps of the run (processes, regions, child samples) |
| POST | `/api/sandbox/:id/memory` | Captures the memory of the sample processes now (environment up) |
| GET | `/api/sandbox/:id/memory/:dumpId/download` | The `.dmp.gz` (audited) |
| GET | `/api/sandbox/:id/summary` | Run summary: the sample's processes, DNS, connections, files and registry |
| GET | `/api/entries/:id/sandbox/sessions` | The sample's runs (environments), newest first |
| GET | `/api/sandbox/:id/artifacts/:artifactId` | One stored screenshot (PNG) |
| GET | `/api/sandbox/:id/pcap` | Downloads the environment's pcap (recorded in the audit log) |

---

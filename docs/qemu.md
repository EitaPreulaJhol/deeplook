# 🖥️ Analysis sandbox on QEMU/KVM (big-bang)

> 🇧🇷 [Leia em português](qemu.pt-BR.md)

This is the default sandbox: the API talks to the **qemu-runner** container, which controls
**QEMU/KVM** directly. The runner exposes a small control API (ticket, clone, config, tasks, VNC,
screenshot, guest agent) used by DeepLook, so the console, artifacts, Sysmon, automatic run, memory
dump and cleanup keep working without a second control plane.

```
web -> api -> qemu-runner (internal network "sandbox") -> QEMU process per environment
                                                           ├─ qcow2 overlay of the template
                                                           ├─ sample ISO (read-only CD-ROM)
                                                           ├─ QGA  (processes, Sysmon, autorun)
                                                           ├─ VNC  (Unix socket -> noVNC)
                                                           └─ filter-dump (one pcap per run)
```

---

## 1. Requirements

- **x86_64 Linux with KVM**: `/dev/kvm` present and usable. Bare metal, or a VM with **nested
  virtualization** exposed.
- **Docker + Docker Compose**.
- Windows 11 with Docker Desktop and nested virtualization also works. **Docker Desktop on macOS
  and Windows 10 does not provide KVM**; without KVM, QEMU falls back to TCG, which is too slow for
  a Windows analysis VM.
- A Windows template in qcow2 (section 3). The sample execution needs the **QEMU guest agent**
  inside the guest; Sysmon is recommended.
- For the QEMU guest agent, the template needs the VirtIO serial driver. The disk and network can
  stay AHCI/e1000e (no VirtIO block/net), which is closer to a real machine.

Check the host:

```bash
ls -l /dev/kvm
# optional: sudo apt install cpu-checker && sudo kvm-ok
```

The runner container runs as the Node image user (uid 1000), with `/dev/kvm` and the `KVM_GID`
group (default 104):

```yaml
devices: ['/dev/kvm']
group_add: ['104']
```

If `KVM_GID` is different on your host (`stat -c '%g' /dev/kvm`), set it in `.env`.

---

## 2. Quick start

```bash
# 1. Configure the secrets (never commit .env)
cp .env.example .env
# set at least: SESSION_SECRET, QEMU_RUNNER_PASSWORD, POSTGRES_PASSWORD,
# MINIO_ROOT_PASSWORD, S3_SECRET_KEY, ADMIN_PASSWORD, DATA_KEY

# 2. Build the Windows template once (section 3) and copy it to the runner data dir
mkdir -p data/qemu/templates
cp /path/to/windows.qcow2 data/qemu/templates/windows.qcow2
cp /path/to/OVMF_VARS.fd data/qemu/templates/OVMF_VARS.fd

# 3. Bring the stack up
docker compose up -d --build

# 4. Check the sandbox
curl -s http://127.0.0.1:8080/api/sandbox/health   # as an admin, with the session cookie
```

### 2.1 Automated template build

For a new deployment, the optional bootstrap builds and validates the Windows template with the
same custom QEMU/OVMF/SMBIOS used by the runner, installs it atomically and updates the `.env`:

```bash
export SANDBOX_WINDOWS_ISO=/path/to/windows.iso
export SANDBOX_VIRTIO_ISO=/path/to/virtio-win.iso
./scripts/sandbox-bootstrap.sh
```

The ISOs are provided by the user; the project does not download or redistribute Windows. The
bootstrap needs `/dev/kvm`, downloads Sysmon/Autologon into `data/qemu/build/tools`, builds inside
the runner image (20-40 min), keeps a `.old-*` backup of the previous template and runs
`scripts/sandbox-real-check.mjs --read-only` inside the API network after starting the stack (the
build itself validates the guest). The check logs in with `ADMIN_EMAIL`/`ADMIN_PASSWORD`; change the
admin password before the first run, or use `--no-validate`. Use `--no-enable` to leave `.env` untouched. The persona is read from
`scripts/qemu-template/persona.env`; the generated build password is stored in
`data/qemu/build/persona-password` with mode `600`.

Relevant `.env` values (all also in `.env.example`):

```dotenv
SANDBOX_ENABLED=true
SANDBOX_CONSOLE_ENABLED=true

QEMU_RUNNER_URL=http://qemu-runner:8006
QEMU_RUNNER_USER=deeplook
QEMU_RUNNER_PASSWORD=<openssl rand -hex 24>
QEMU_RUNNER_TOKEN=
QEMU_NODE=qemu
QEMU_TEMPLATE_VMID=1000
QEMU_ISO_STORAGE=local
QEMU_DATA_DIR=./data/qemu

QEMU_CPUS=8
QEMU_MEMORY_MB=4096
QEMU_RUNNER_MEM_LIMIT=24g

SANDBOX_CAPTURE_MODE=qemu
QEMU_CAPTURE=true
QEMU_ALLOW_EGRESS=false

QEMU_UEFI=true
QEMU_TPM=false
QEMU_CPU_MODEL=host
QEMU_CPU_FLAGS=-hypervisor,kvm=off
QEMU_MACHINE=q35
QEMU_MAC_PREFIX=B8:2A:72
QEMU_DISK_MODEL=Samsung SSD 870 EVO 500GB
QEMU_BOOT_ORDER=c
QEMU_SANDBOX=true
QEMU_SMBIOS=
QEMU_MAX_ISO_MB=1024

SANDBOX_TTL_MINUTES=60
SANDBOX_MAX_ACTIVE=4
SANDBOX_MAX_PER_USER=2
```

`QEMU_RUNNER_URL` is the runner control endpoint. It must be set when the sandbox is enabled.

The runner has **no published port**; it lives only on the internal `sandbox` network. The API is
the only client.

---

## 3. Windows template

The template is a **shut-down qcow2** with:

- Windows 10/11 (LTSC is a good choice for a lab);
- the analysis tools you use;
- the **VirtIO serial driver** and the **qemu-guest-agent**;
- **Sysmon** (recommended; the artifact collector reads its events);
- automatic logon for a regular user (so the automatic run appears on the console);
- Windows Update disabled and Defender sample submission disabled.

### 3.0 Hardware profiles

The machine identity is a profile in `scripts/qemu-template/profiles/<id>.env`. A profile defines
the SMBIOS/BIOS strings, CPU count/model, disk model/serial, MAC OUI and persona. Select one with:

```bash
./scripts/sandbox-bootstrap.sh --list-profiles
./scripts/sandbox-bootstrap.sh --profile dell-precision-5810
# switch to a template that was already built (no ISOs needed):
./scripts/sandbox-bootstrap.sh --profile hp-z440 --activate
```

The bootstrap builds `data/qemu/build/<profile>/out`, installs
`data/qemu/templates/<profile>/{windows.qcow2,OVMF_VARS.fd}` and points `.env` at that template
(`QEMU_PROFILE`, `QEMU_TEMPLATE_PATH`, `QEMU_TEMPLATE_VARS`) as the default. Existing profiles:

| Profile | Identity |
|---|---|
| `dell-precision-5810` | Dell Precision Tower 5810 / Xeon E5-2667 v4 | validated |
| `hp-z440` | HP Z440 Workstation / Xeon E5-2667 v4 | validated |
| `lenovo-p510` | Lenovo ThinkStation P510 / Xeon E5-2667 v4 | validated |
| `dell-q35-nvme` | Dell Precision 5810 / Q35 / Intel NVMe | validated |
| `dell-optiplex-9020` | Dell OptiPlex 9020 / Core i7-4770 / Q87 | validated (default) |
| `hp-elitedesk-800-g1` | HP EliteDesk 800 G1 SFF / Core i7-4770 | catalog; build on request |
| `lenovo-thinkcentre-m93p` | Lenovo ThinkCentre M93p / Core i7-4770 | catalog; build on request |

The profile in `.env` is the default; the launch dialog lists the installed templates and can pick
another profile for one environment (`profile` field in `POST /api/entries/:id/sandbox`). Several
templates can coexist. Runtime profile metadata (`templates/<id>/profile.json`) carries CPU model,
topology, memory, SMBIOS and disk/NVMe identity, so a single environment can select a different
installed profile without changing the runner's `.env`. The QEMU chipset remains Q35/ICH9 for every
profile: SMBIOS alone does not turn Q35 into C612/X99.
The `dell-q35-nvme` profile uses an Intel-ID NVMe controller with a Dell subsystem; C612+NVMe was
tried separately, but the C612 host bridge ID remains a boot blocker (see 9.1). The consumer
profiles use QEMU's `Haswell` CPU model with the CPUID brand patched to Core i7-4770; the
`dell-optiplex-9020` template was built and booted with 4c/8t and 8 GB. The HP/Lenovo consumer
identities are catalog entries until built; like the other pre-existing templates, older templates
need a rebuild (or refreshed `profile.json`) to use the per-profile runtime metadata.

### 3.0.1 Linux template

`./scripts/sandbox-linux.sh` builds and installs `data/qemu/templates/linux-ubuntu` (`disk.qcow2`,
`OVMF_VARS.fd` and a `profile.json` with `"os": "linux"`), without ISOs. It needs KVM and access to
`cloud-images.ubuntu.com`, `archive.ubuntu.com`, `security.ubuntu.com` and `packages.microsoft.com`.
`QEMU_PROFILE` remains the Windows one: DeepLook uses this template for Linux samples. To make your own, put a
`disk.qcow2` in another folder of `data/qemu/templates/`, with `qemu-guest-agent`, Sysmon for Linux, `auditd`
and Python 3 (see `scripts/qemu-template/setup-linux.sh`).

### 3.0.2 Android template

`./scripts/sandbox-android.sh` builds and installs `data/qemu/templates/android`: the BlissOS 15.9 image, checked by SHA-256
and not modified, with the `qemu-guest-agent` and Frida next to it, and a first start with KVM so each environment comes
up faster. It needs access to `sourceforge.net`, `github.com` and `deb.debian.org`. Each VM uses 4 GB of memory.

### 3.1 Unattended builder

`scripts/qemu-template/build-windows.sh` builds it on a Linux host with QEMU, OVMF and
`xorriso`/`genisoimage`:

```bash
WIN_ISO=/path/to/en-us_windows_10_enterprise_ltsc_2021.iso \
VIRTIO_ISO=/path/to/virtio-win-0.1.271.iso \
BUILD_DIR=/tmp/winbuild \
./scripts/qemu-template/build-windows.sh
```

For UEFI Windows media the builder copies the ISO locally and replaces the hidden El Torito
`efisys.bin` with the media's own `efisys_noprompt.bin`, so setup does not wait for a key at the
"Press any key" prompt. It also gives the builder container more RAM than the guest
(`SANDBOX_BUILD_MEM_LIMIT`, default `12g`); the consumer profile uses 8 GB. The original ISO is
never modified.

Output:

```
/tmp/winbuild/out/windows.qcow2
/tmp/winbuild/out/OVMF_VARS.fd
```

Copy both to `data/qemu/templates/` (`windows.qcow2` and `OVMF_VARS.fd`). The builder:

- boots the Windows ISO with UEFI and an `autounattend.xml` (GPT/EFI, local persona account,
  autologon, no OOBE);
- installs the VirtIO serial driver and the QGA from the virtio-win ISO;
- installs Sysmon from the tools ISO and keeps the configuration under a generic path; the Sysmon
  service/driver and `C:\Windows\Sysmon64.exe` remain (a custom ETW collector is required to remove
  that signature), but `C:\Tools` and the `.bat` are gone;
- moves the autologon password to the LSA secret, disables Windows Update, Defender
  real-time/sample submission and hibernation, and removes the build logs, unattended leftovers,
  tools, Prefetch entries and Sysmon log;
- reboots and waits for `C:\Windows\Temp\winsetup.done` through QGA, deletes the sentinel, clears
  the Sysmon log and powers the VM off before converting the disk to qcow2.

Use the **same custom QEMU** as the runner when building the template; a template installed with the
stock Debian QEMU keeps stale PnP keys even after the custom devices replace them. The recommended
way is to run the builder inside the runner image:

```bash
mkdir -p /tmp/winbuild
docker run --rm --device /dev/kvm --group-add 104 \
  -v "$PWD/scripts:/scripts:ro" \
  -v /tmp/winbuild:/build \
  -v /path/to/windows.iso:/isos/windows.iso:ro \
  -v /path/to/virtio-win.iso:/isos/virtio.iso:ro \
  -e WIN_ISO=/isos/windows.iso -e VIRTIO_ISO=/isos/virtio.iso \
  -e BUILD_DIR=/build -e OUT_DIR=/build/out \
  --entrypoint /bin/bash deeplook-qemu-runner \
  -c '/scripts/qemu-template/build-windows.sh'
```

The builder uses the image's `/opt/qemu` (QEMU 11.1.4 + patches), `python3`, `genisoimage` and
`qemu-img`; no host QEMU is needed. The default `CPU_FLAGS` and `SMBIOS` are the same stealth profile
as the runner; override them with `-e CPU_FLAGS=...` / `-e SMBIOS=...` only if you change the target
hardware.

The script keeps the VM running if QGA never answers, so you can open VNC at
`127.0.0.1:5902` and inspect it. The logs are in `/tmp/winbuild/`.

The template is built with a generated password and a persona from `persona.env`; when the
Autologon tool is available, the password is stored in the guest LSA secret and is not left in
`Winlogon\DefaultPassword`. If the download fails, setup keeps the plaintext fallback and logs a
warning. The builder files are in `scripts/qemu-template/`:

| File | Purpose |
| ------------------ | ---------------------------------------------------------------------------------- |
| `autounattend.xml` | Windows Setup: UEFI/GPT, product key, persona account, autologon, first logon      |
| `persona.env`      | user, hostname, organization, locale and timezone of the guest                     |
| `setup.ps1`        | installs QGA/Sysmon, configures LSA autologon, cleans the build traces and reboots |
| `sysmonconfig.xml` | Sysmon configuration, copied to a generic path and loaded by the service                              |
| `qga-wait.py`      | waits for QGA and the sentinel, deletes the sentinel and clears the Sysmon log     |
| `qmp-key.py` | presses a key so the Windows ISO boots from CD on the first boot |

### 3.2 Manual template

If you already have a qcow2/raw template from another hypervisor:

1. Export or copy the qcow2/raw disk from the other hypervisor.
2. Convert it: `qemu-img convert -O qcow2 disk.raw windows.qcow2`.
3. Boot it once under the runner (or with the same QEMU command line) and make sure the disk
   controller and NIC match the runner defaults: **AHCI/SATA** (`ide-hd`) and **e1000e**. A template
   installed with VirtIO block/net may not boot with AHCI/e1000e; rebuild or keep the VirtIO devices
   and adjust the runner args.
4. Install the QGA (VirtIO serial + `qemu-ga-x86_64.msi`) and Sysmon.
5. Shut it down cleanly and use the qcow2 as the template.

The runner copies `OVMF_VARS.fd` per VM. If the template has no `OVMF_VARS.fd`, the runner falls back
to the distribution default; Windows usually finds its own boot entry, but keeping the template NVRAM
is more deterministic.

---

## 4. How provisioning works

1. The API downloads the sample and builds an ISO9660 containing only the sample, with a generic
   volume label. No hash file or README is placed in the guest.
2. It uploads the ISO to the runner (`POST /nodes/<node>/storage/<storage>/upload`, streaming
   multipart).
3. It asks for the next VMID (`/cluster/nextid`) and clones the template
   (`POST /nodes/<node>/qemu/<template>/clone`). The runner creates a qcow2 overlay with the template
   as a **backing file** (instant, copy-on-write); if the template cannot be used as a backing file,
   the API falls back to a full copy.
4. It configures the clone (`PUT .../config`): name, description, tags and
   `ide2=<iso>,media=cdrom`.
5. It starts the clone (`POST .../status/start`); the runner spawns QEMU/KVM and returns a task.
6. The console opens through `vncproxy` + `vncwebsocket` (noVNC), and the artifact collector uses
   QGA (`agent/exec`) and QMP (`screendump`).

When the session ends, the API:

1. takes the last artifacts;
2. shuts the VM down (`status/shutdown`, then `status/stop` if needed);
3. fetches the pcap from the runner (`/runner/vms/<vmid>/pcap`), stores it in MinIO and queues
   Suricata;
4. deletes the VM (`DELETE /qemu/<vmid>`) and the sample ISO.

The runner deletes the overlay, the OVMF NVRAM copy, the pcap and the log directory together.

---

## 5. Console and credentials

- QEMU VNC listens on a **Unix socket** inside the VM directory; nothing is exposed on TCP.
- The runner sets an ephemeral VNC password (`set_password`) and returns it from `vncproxy`.
- The API proxies the WebSocket on the backend; the browser only sees
  `/api/sandbox/<id>/console/ws`.
- noVNC fetches the ephemeral password from `GET /api/sandbox/:id/console/credentials` during the
  RFB handshake. The ticket never reaches the front end.
- The console window has the toolbar (extend, screenshot, discard); the screenshot button reads the
  noVNC canvas.

The runner ticket is derived from `QEMU_RUNNER_PASSWORD` and is stable across runner restarts, so the
API's ticket cache remains valid. Changing the password invalidates the old ticket.

---

## 6. Network capture

With `QEMU_CAPTURE=true` and `SANDBOX_CAPTURE_MODE=qemu` (or `auto`), the runner starts QEMU with:

```
-object filter-dump,id=dump0,netdev=net0,file=<vm>/traffic.pcap
```

The pcap belongs to the VM, from boot to shutdown. The API downloads it when the session ends and
stores it as `sandbox/<entry>/<session>/captura.pcap`; Suricata reads it with the ET Open rules (if
`SURICATA_URL` is configured). No MikroTik, no TZSP, no netcap.

Packet count: the runner counts pcap records when serving the file (`x-packets`); the API uses it to
decide whether to enqueue Suricata.

### Egress

The analyst picks the network for each environment ([`docs/sandbox.md`](sandbox.md), "VM network"). The first two
options come ready and let nothing out:

- **Isolated:** QEMU user-mode networking with `restrict=on`: the guest gets an IP and a gateway but
  cannot reach the host, the LAN or the Internet.
- **Simulated internet:** QEMU hands the frames to a gateway process (`/opt/netgw/netgw`) over a Unix
  socket (`-netdev stream`). If the gateway dies, the VM is left without a network.

The **real internet** is off by default. To offer it:

1. In `.env`, turn the profile on and point the runner at the proxy:
   ```bash
   COMPOSE_PROFILES=sandbox-internet
   QEMU_EGRESS_PROXY=http://sandbox-egress:3128
   ```
   (already using another profile? separate them with a comma.)
2. Send its subnet through a VPN. Without it, the attacker sees **your IP**, and your ISP may receive an
   abuse complaint. With WireGuard on the host (`wg0`):
   ```bash
   sudo ip route add default dev wg0 table 251
   ```
   ```bash
   sudo ip rule add from 172.31.253.0/24 table 251 priority 251
   ```
3. Start it and check that the outbound IP is the VPN's:
   ```bash
   docker compose up -d --build
   ```
   ```bash
   docker compose exec sandbox-egress node -e "require('https').get('https://ifconfig.me/ip',r=>r.pipe(process.stdout))"
   ```

The runner stays on the internal network: the only way out is `sandbox-egress`, which resolves the name
once and refuses the internal network, loopback, cloud metadata and the ports in
`SANDBOX_EGRESS_BLOCKED_PORTS`. The sample's DNS goes over TCP, through the same proxy, to `QEMU_EGRESS_DNS`.

`QEMU_ALLOW_EGRESS=true` (legacy) only drops `restrict=on` in the isolated mode; prefer the modes above.

---

## 7. Environment variables

| Variable | Description | Default |
| --------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------- |
| `QEMU_RUNNER_URL` | Runner base URL as seen by the API | `http://qemu-runner:8006` |
| `QEMU_RUNNER_USER` | Runner user (the API's ticket login) | `deeplook` |
| `QEMU_RUNNER_PASSWORD` | Shared secret (API login and VNC ticket derivation) | — |
| `QEMU_RUNNER_TOKEN` | Token for the internal `/runner/*` endpoints; empty = password | — |
| `QEMU_NODE` | Logical node name in the control API | `qemu` |
| `QEMU_TEMPLATE_VMID` | Logical VMID of the template | `1000` |
| `QEMU_TEMPLATE_PATH` | Template qcow2 inside the runner | `/var/lib/deeplook/templates/windows.qcow2` |
| `QEMU_TEMPLATE_VARS` | Template OVMF NVRAM inside the runner | `/var/lib/deeplook/templates/OVMF_VARS.fd` |
| `QEMU_DATA_DIR` | Host directory mounted at `/var/lib/deeplook` | `./data/qemu` |
| `QEMU_CPUS` / `QEMU_MEMORY_MB` | vCPU and RAM per environment | `8` / `4096` |
| `QEMU_CPU_CORES` / `QEMU_CPU_THREADS` | Optional topology; `8` + `4`/`2` = 4c/8t | empty / empty |
| `QEMU_RUNNER_MEM_LIMIT` | Memory limit of the runner container (all VMs) | `24g` |
| `QEMU_CAPTURE` | `filter-dump` pcap per environment | `true` |
| `QEMU_ALLOW_EGRESS` | Remove slirp `restrict=on` (see section 6) | `false` |
| `QEMU_UEFI` | Use OVMF (the template must match) | `true` |
| `QEMU_TPM` / `QEMU_SWTPM_BIN` | swtpm per VM (Windows 11) | `false` / `swtpm` |
| `QEMU_CPU_MODEL` / `QEMU_CPU_FLAGS` | QEMU `-cpu` model and extra flags | `host` / `-hypervisor,kvm=off` |
| `QEMU_MACHINE` | QEMU machine type | `q35` |
| `QEMU_MAC_PREFIX` | OUI for the guest MAC (never `52:54:00`) | `B8:2A:72` |
| `QEMU_DISK_MODEL` | Disk model reported by the emulated AHCI disk | `Samsung SSD 870 EVO 500GB` |
| `QEMU_BOOT_ORDER` | QEMU boot order | `c` |
| `QEMU_SANDBOX` | QEMU's own seccomp sandbox | `true` |
| `QEMU_SMBIOS` | Extra `-smbios` args separated by `;` (empty = Dell default profile) | — |
| `QEMU_MAX_ISO_MB` | ISO upload limit | `1024` |
| `QEMU_RECORD_EVERY_S` / `QEMU_RECORD_MAX_FRAMES` / `QEMU_RECORD_MAX_MB` | Screen recording: seconds between frames (`0` turns it off), frames and size per environment | `2` / `200` / `32` |
| `SANDBOX_CAPTURE_MODE` | `auto`, `qemu`, `mikrotik`, `off` | `auto` |
| `SANDBOX_TTL_MINUTES` | Lifetime of an environment | `60` |
| `SANDBOX_MAX_ACTIVE` / `SANDBOX_MAX_PER_USER` | Active environment limits | `4` / `2` |

The runner reads only the `QEMU_*` variables; the API reads the control variables and maps
`QEMU_RUNNER_*` onto its internal control client.

---

## 8. Security

The runner is a **sacrificial sandbox**, not a trusted service:

- **No Docker socket.** The runner cannot create containers or touch the host.
- **No host mounts** besides `QEMU_DATA_DIR`; the root filesystem is read-only, `/tmp` and `/run`
  are tmpfs, and all capabilities are dropped.
- **Non-root** QEMU (Node image user, uid 1000) with only `/dev/kvm`.
- **Internal network**: the runner is only on `sandbox`, an `internal` bridge without a host
  address. It cannot reach the DB, MinIO, the Internet or the LAN. The API is the only client.
- **No shared folders / clipboard / SPICE / 9p** between host and guest. The sample arrives via a
  read-only ISO.
- **QEMU seccomp** (`-sandbox on,...`) and the container seccomp profile.
- **Per-environment overlay**: the template is never written; the clone is discarded.
- **No sample secrets in the runner**: it has no S3 credentials. The API sends the ISO and fetches
  the pcap.

A QEMU/KVM escape is not impossible. If the runner shares the host with the API, the database and
MinIO, an escape can reach them. For production, run the runner on a **separate host** (or at least
a separate Docker host/VM) and connect the API over a private network. The compose default keeps the
runner on an internal bridge, which bounds the network reach but not a kernel/host compromise.

Also:

- Keep QEMU, the kernel and the container image patched. QEMU has a regular CVE stream.
- Do not expose the runner port. It is not published.
- Keep `QEMU_RUNNER_PASSWORD` long and unique; it is the only credential between API and runner.
- The Windows template must not contain real credentials, browser profiles or corporate data.
- Backups: only the template and `QEMU_DATA_DIR` matter; the overlays are disposable.

---

## 9. Stealth (current build)

The runner image builds **QEMU 11.1.4, SeaVGABIOS 1.17.0 and OVMF (EDK2 stable-202508) from source**.
The patch/build set is:

1. QEMU ACPI OEM ID / table ID: `BOCHS`/`BXPC` → `DELL`/`CBX3`.
2. QEMU no longer exposes the `QEMU0002` fw_cfg ACPI device in the DSDT.
3. SeaVGABIOS VBE/debug strings: `SeaBIOS` → `Dell Inc.`/`VGA BIOS` (the option ROM itself is
   rebuilt, not binary-patched).
4. OVMF PCDs: firmware vendor `Dell Inc.`, firmware version `2.18.0`, ACPI default OEM/table/creator
   IDs `DELL`/`CBX3`/`DELL` (this also covers the BGRT table), and the TianoCore boot logo replaced
   by a black frame.
5. USB identities: the QEMU HID devices use Logitech vendor/product IDs and strings; the NEC xHCI
   controller becomes an Intel C612 `8086:8d31` with a Dell subsystem ID.


The rest is configuration:

- `QEMU_CPU_FLAGS=-hypervisor,kvm=off` hides the CPUID hypervisor bit and the `KVMKVMKVM` vendor
  leaf. Windows 10 LTSC boots and QGA works with it; test your Windows version before relying on it.
- `QEMU_SMBIOS` supplies a consistent Dell Precision 5810 profile (types 0/1/2/3/4/11/17, BIOS A34) matching the
  Xeon E5-2667 v4 host CPU. Adjust it to the hardware you want to imitate; the builder uses the same
  profile.
- AHCI + `e1000e` + a realistic disk model/serial + a real MAC OUI (never `52:54:00`).
- No VirtIO disk/net, no 9p, no clipboard, no SPICE, no `vmport`/`pvpanic`/virtio-rng/balloon.
- Build the template with the **same custom QEMU, OVMF and SMBIOS**. A template installed with stock
  QEMU keeps stale PnP registry keys (`ACPI\QEMU0002`, `PCI\VEN_1234...`) even after the devices are
  gone; Windows only drops them with a fresh install or a careful `pnputil` cleanup.

### 9.1 Stealth check

`scripts/qemu-template/stealth-check.c` is a small Windows x64 console tool (built with MinGW-w64)
that prints CPUID, SMBIOS, ACPI tables, ACPI/PCI enum keys, MACs, BIOS/disk registry values and
analysis services/processes. It is not installed in the template: the host uploads it to a
temporary guest path, runs it and deletes it.

```bash
# from the host, with the environment running:
python3 scripts/qemu-template/run-stealth-check.py \
  --socket data/qemu/vms/<vmid>/qga.sock
```

Expected result with the current build:

```
cpuid_hypervisor_bit=0
cpuid_hypervisor_vendor=
acpi_blob_DSDT_qemu0002=0
acpi_blob_DSDT_bochs=0
acpi_blob_DSDT_bxpc=0
acpi_FACP_oem_id=DELL
acpi_FACP_table_id=CBX3
acpi_BGRT_oem_id=DELL
acpi_BGRT_table_id=CBX3
acpi_BGRT_creator_id=DELL
pci_enum_VEN_1234&DEV_1111...=present   # stock VGA, the remaining VGA leak
pci_enum_VEN_1AF4&DEV_1003...=present   # QGA VirtIO serial (required)
```

Measured on the development host (Windows 10 LTSC 2021, QEMU 11.1.4):

| Signal | Stock QEMU/template | Current build |
| ----------------------- | -------------------- | ------------------------------ |
| CPUID hypervisor bit | `1` | `0` |
| CPUID hypervisor vendor | `KVMKVMKVM` | empty |
| ACPI OEM/table IDs | `BOCHS`/`BXPC` | `DELL`/`CBX3` |
| BGRT OEM/table/creator | `INTEL`/`EDK2`/empty | `DELL`/`CBX3`/`DELL` |
| `QEMU0002` in DSDT/enum | present | absent |
| SMBIOS BIOS/CPU/DIMM | `QEMU`/`pc-q35-...` | Dell A34 / Xeon E5-2667 v4 / Samsung DIMM |
| Chipset | Q35/ICH9 | Q35/ICH9 (C612 attempt breaks Windows boot) |
| NVMe controller | — | Intel `8086:5845`, model `INTEL SSDPEKKW512G7`, Dell subsystem |
| ICH9 LPC/SMBus/AHCI subsystem | `1af4:1100` | Intel `8086:2918` / `8086:2930` / `8086:2922` |
| Host bridge / VGA subsystem | `1af4:1100` | Intel `8086:29c0` / QEMU `1234:1111` |
| CPU topology | 4 vCPU | 8 vCPU (matches the E5-2667 v4) |
| VGA PCI ID | `1234:1111` | `1234:1111` (kept for display; subsystem is `1234:1111`) |
| VGA option ROM strings | `SeaBIOS ...` | `Dell Inc. ...` |
| USB HID | `0627:0001` | Logitech `046d:c31c`/`046d:c077` |
| USB xHCI | `1033:0194` | Intel C612 `8086:8d31`, Dell subsystem |
| QGA VirtIO serial | `1AF4:1003` | `1AF4:1003` (required) |
| MAC OUI | `52:54:00` | `B8:2A:72` (Dell) |

Remaining known leaks:

- QGA (VirtIO serial port + service) and Sysmon (service/driver). They are required for artifacts
  and the automatic run. Renaming the service/executable helps against commodity malware, not
  targeted samples.
- The VGA **PCI device ID** is still `1234:1111`. Changing it to Intel/Matrox/NVIDIA made Windows
  fail to initialize the display, even after rebuilding the VGA option ROM with the matching PCI
  header and installing the template from scratch with the changed ID. The option ROM is neutral,
  but the ID stays until a custom display device with a matching guest driver (or GPU passthrough)
  is available.
- The **Q35/ICH9 chipset IDs** remain stock. The C612 experiment was isolated: the C612 LPC ID
  (`8086:8d44`) and SMBus ID (`8086:8d22`) boot, but the C612 host bridge ID (`8086:6f00`) makes
  Windows stop before initializing the display; the SMBus ID also has no driver and shows an error.
  A full C612/X99 profile needs a correctly emulated host bridge (or passthrough) and a compatible
  SMBus/storage driver, not just a PCI ID patch.
- **Timing/KVM exits are not solved.** `rdtsc` around a `cpuid` measures a median of about 2,300
  cycles in the guest, against ~18-21 cycles for a plain `rdtsc` (the host's native `cpuid` is
  ~104 cycles); `+invtsc`, `-pmu` and `kernel_irqchip=on` did not change the median. Pafish flags "RDTSC forcing a VM exit". CPUID is a
  VM exit handled below QEMU; closing this requires a different hypervisor/kernel or hardware, not
  a guest/template change. Host tuning (`isolcpus`, `nohz_full`, C-states/performance governor,
  vCPU pinning) can reduce jitter and the worst case, not the median. Do not claim it is fixed.
- A template built before the switch to the custom QEMU: rebuild it (recommended) or remove the
  stale device keys with `pnputil`/registry cleanup. The API also removes the old
  `SUBSYS_11001AF4` PCI device keys from each clone before the sample runs.

### 9.2 C612/X99 emulation status

The C612 work is not shipped. The Q35 `mch` cannot be turned into a C612 by changing PCI
IDs: the C612 LPC (`8086:8d44`) and SMBus (`8086:8d22`) IDs boot, but the SMBus has no
Windows driver (yellow error), and the C612 host bridge ID (`8086:6f00`) stops Windows and
WinRE before display initialization. Adding a dummy MCHBAR at `0xfedc0000` did not change
that result.

A future C612 profile needs a dedicated emulated host bridge/IIO, not a global ID patch:

- a machine type derived from Q35 with a C612 host bridge (vendor/device/revision, MCHBAR,
  DMIBAR, PCIEXBAR, PAM/SMRAM and the memory-controller registers Windows touches);
- C612 PCH functions (LPC, SMBus, SATA, xHCI) behind the same machine, with a driver strategy
  for SMBus/SATA;
- matching ACPI MCFG/DMAR/DSDT and OVMF behavior, validated with WinRE before the template;
- no PCI passthrough. Keep Q35 as the default until the new machine boots and passes the
  stealth checks.

### 9.3 Pafish baseline (Windows 10 LTSC 2021)

`pafish64.exe` v0.6 was run inside the guest (headless, `pafish64.exe < nul`), with the result in
`pafish-out.txt`/`pafish.log`. Summary:

- **QEMU detection: all OK** — SCSI identifier, `SystemBiosVersion` registry and CPU brand string.
- **Bochs, VirtualBox, VMware, Sandboxie and Wine: all OK.**
- **Hypervisor bit and vendor: OK.**
- **Traced, but not VM-specific:** RDTSC forcing a VM exit; mouse presence/movement/click/double-click
  (no pointer input in a headless run); dialog/RTT confirmation (no interactive desktop); OS uptime
  (the environment had just booted). These are expected in a headless QGA session and are useful
  reminders to run the interactive checks from the console.

`al-khaser` 1.1.0 is downloaded by `download-tools.sh` for a separate validation VM; it is not
copied to the analysis template. Run it from the interactive console (it has a console UI and a
`log.txt`) for a complete baseline. It is not a pass/fail gate; compare before/after and look for
new QEMU/KVM detections.

For a broader baseline, run [pafish](https://github.com/a0rtega/pafish) and
[al-khaser](https://github.com/LordNoteworthy/al-khaser) inside the guest and compare before/after.
They are baselines, not proof.

The stock Debian QEMU image is kept as `apps/qemu-runner/Dockerfile.dist` for reference/fallback.
The custom build is GPLv2; distribute the source and patches with the image (or a written offer).

## 10. Troubleshooting

| Symptom | Likely cause / fix |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sandbox/health` → `host-acessivel: false` | Runner not up, wrong `QEMU_RUNNER_URL`, or password mismatch |
| `template` check false | `data/qemu/templates/windows.qcow2` missing or not readable by uid 1000 |
| Runner logs `template ainda ausente` | Copy the template and `OVMF_VARS.fd` to `QEMU_DATA_DIR/templates` |
| QEMU exits immediately | Check `data/qemu/logs/<vmid>.log`; usually a device option, missing OVMF or a disk/controller mismatch |
| `KVM acceleration is not available` / very slow | `/dev/kvm` not exposed, no nested virtualization, or the user is not in `KVM_GID` |
| Console opens but noVNC says "failed" | VNC password/ticket mismatch; check runner and API logs; restart the session |
| Guest agent not running | VirtIO serial driver + QGA not installed in the template; `sc query qemu-ga` in the guest |
| Sysmon reason "formato inesperado" | QGA output decoding; the runner must return plain text (not base64) to the API. Fixed in the current runner; rebuild it |
| ISO upload 401 | Runner restarted with a different password; the ticket is stable if the password did not change. Check `QEMU_RUNNER_PASSWORD` on both sides |
| pcap with 0 packets | `QEMU_CAPTURE=false`, guest never initialized the NIC, or the session was closed before boot |
| `data/qemu` permission denied | The host directory must be writable by uid 1000: `sudo chown -R 1000:1000 data/qemu` |
| Windows template boots to UEFI shell | Missing/bad `OVMF_VARS.fd` or the EFI partition has no boot entry; boot a Windows ISO in repair mode or copy `bootmgfw.efi` to `\EFI\BOOT\BOOTX64.EFI` |
| `qemu-img create` backing file error | Template format/path; `qemu-img info` the template and check `QEMU_TEMPLATE_PATH` |
| Windows shows "Guest has not initialized the display" | Do not change the VGA PCI IDs; the stock `1234:1111` is needed for this template. The option ROM is already rebuilt with neutral strings; do not change the PCI IDs. A custom display device/driver would be the next step |

Logs:

```bash
docker compose logs -f qemu-runner api
docker compose exec qemu-runner ls -l /var/lib/deeplook/vms
docker compose exec qemu-runner tail -100 /var/lib/deeplook/logs/<vmid>.log
```

The runner state is in `data/qemu/state.json`; it is reconciled with the database at API boot
(`recoverStuckSessions` + `reconcileOrphans`). Deleting the state file while VMs are running is not
recommended; stop the runner and clean `vms/` if you need a hard reset.

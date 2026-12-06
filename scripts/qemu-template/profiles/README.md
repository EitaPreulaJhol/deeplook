# Hardware profiles

Each `.env` here is one machine identity used by `scripts/sandbox-bootstrap.sh --profile <id>`.
The profile controls the Windows template build and the active runner configuration. The QEMU
binary is shared: a profile changes SMBIOS/persona/CPU/disk/MAC, not the emulated chipset model.

`dell-precision-5810` was the original Xeon baseline. `hp-z440` and `lenovo-p510` are the same
Xeon E5-2667 v4 platform with different vendor identities. `dell-q35-nvme` uses Q35 with an
Intel-ID NVMe boot disk.

The current consumer profiles are `dell-optiplex-9020`, `hp-elitedesk-800-g1` and
`lenovo-thinkcentre-m93p`: Haswell i7-4770, Q87-era identity, 4c/8t, 8 GB and SATA. The Dell
OptiPlex 9020 was built and booted in the development environment; the HP and Lenovo entries are
catalog profiles until built with `--profile <id>`.

A profile can be selected with `SANDBOX_PROFILE=<id>` or `--profile <id>`. The bootstrap writes the
selected values into `.env` as the default; the launch dialog can choose any installed template for
a single environment. The active/default profile is shown in the runner and API status.

The chipset IDs are still Q35/ICH9 for every profile. C612/X99 identity needs more than SMBIOS and
a storage ID; the C612 host bridge ID still stops Windows before display init and was removed.

The build writes runtime metadata to `templates/<id>/profile.json`: machine, CPU model/flags,
topology, memory, SMBIOS, storage and MAC prefix. The runner uses that metadata when an environment
picks a profile, so the runner's `.env` does not have to match every installed template. Templates
built before this metadata was added need a rebuild (or refreshed `profile.json`).

# Hardware profiles

Each `.env` here is one machine identity used by `scripts/sandbox-bootstrap.sh --profile <id>`.
The profile controls the Windows template build and the active runner configuration. The QEMU
binary is shared: a profile changes SMBIOS/persona/CPU/disk/MAC, not the emulated chipset model.

The first profile is `dell-precision-5810` (the validated baseline). `hp-z440` and `lenovo-p510`
are the same Xeon E5-2667 v4 platform with different vendor identities; both were built and booted
in the development environment. Other profiles are built only when requested.

A profile can be selected with `SANDBOX_PROFILE=<id>` or `--profile <id>`. The bootstrap writes the
selected values into `.env` as the default; the launch dialog can choose any installed template for
a single environment. The active/default profile is shown in the runner and API status.

The chipset IDs are still Q35/ICH9 for every profile. C612/X99 identity needs a compatible storage
path (NVMe or a driver) and is tracked separately; SMBIOS alone does not make a C612.

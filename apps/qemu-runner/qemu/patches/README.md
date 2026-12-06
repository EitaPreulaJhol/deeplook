# QEMU stealth patches

These patches are applied to a pinned QEMU source in `apps/qemu-runner/Dockerfile`. They are
deliberately small and readable; the rest of the realism comes from the template, `QEMU_SMBIOS`,
`QEMU_CPU_FLAGS` and the device choices (AHCI, e1000e, no VirtIO disk/net).

| Patch                         | What it changes                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `0001-acpi-oem-ids.patch`     | ACPI OEM ID / OEM table ID from `BOCHS`/`BXPC` to `DELL`/`CBX3`                      |
| `0002-hide-fw-cfg-acpi.patch` | Stops exposing the `QEMU0002` fw_cfg ACPI device in the DSDT                         |
| `0003-usb-identity.patch`     | USB HID IDs/strings become Logitech; NEC xHCI becomes Intel C612 with Dell subsystem |
| `0004-nvme-subsystem.patch`   | NVMe subsystem becomes Dell (`1028:06b7`)                                            |
| `0005-ich9-subsystem.patch`   | ICH9 LPC/SMBus/AHCI subsystem IDs become Intel instead of Red Hat (`1af4:1100`)      |

The VGA IDs are intentionally **not** patched: changing them to Intel/Matrox made Windows fail to
initialize the display in this template. The VGA remains `1234:1111` until a custom VGA
BIOS/option ROM is built.

What is **not** patched (and remains a detection surface):

- SeaBIOS/SeaVGABIOS/OVMF strings and boot logo.
- QEMU VGA BIOS (`vgabios-stdvga.bin`) strings.
- The VGA `1234:1111` (kept stock so Windows initializes the display); the USB xHCI is now
  `8086:8d31` and the HID devices use Logitech IDs.
- Timing (`RDTSC`/KVM exits), CPUID leaves other than the hypervisor bit/vendor exposed by
  `-cpu host,-hypervisor,kvm=off`.
- QGA (VirtIO serial + service) and Sysmon; they are required for the artifacts.

The `stealth-check.exe` tool (in `scripts/qemu-template`) prints the current inventory inside the
guest. Use it after every QEMU/template change; do not treat any single check as proof.

QEMU is GPLv2. If you distribute the image, publish the source and these patches (or a written
offer), as required by the license.

## Firmware (not patches in this directory)

The image also builds, in separate Docker stages:

- **SeaVGABIOS 1.17.0** (`firmware/vgabios`): the stdvga option ROM is rebuilt with the VBE and debug
  strings changed from `SeaBIOS` to `Dell Inc.`/`VGA BIOS`.
- **OVMF / EDK2 stable-202508** (`firmware/ovmf`): PCDs for firmware vendor/version and ACPI default
  OEM/table/creator IDs (including BGRT), plus a black boot logo instead of the TianoCore logo.

The VGA PCI IDs are intentionally not changed; see the note above.

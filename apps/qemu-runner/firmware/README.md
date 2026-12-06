# Firmware do runner QEMU

Estas etapas entram na imagem `apps/qemu-runner`:

- **`vgabios/`**: SeaBIOS `rel-1.17.0` com `vgabios-stdvga.bin` customizado. As strings VBE
  (`SeaBIOS VBE...`, `SeaBIOS Developers`) e o debug `Start SeaVGABIOS` viram `Dell Inc.`/`VGA BIOS`.
  O binário substitui `pc-bios/vgabios-stdvga.bin` do QEMU.
- **`ovmf/`**: EDK2 `edk2-stable202508` com:
  - `PcdFirmwareVendor` = `Dell Inc.`;
  - PCDs ACPI padrão (BGRT e outras tabelas) = OEM ID `DELL`, table ID `CBX3`, creator `DELL`;
  - logo do TianoCore substituído por um frame preto (`Logo.bmp`);
  - `PcdFirmwareVersionString` = `2.18.0` (via `FIRMWARE_VER`).

O build do OVMF baixa o EDK2 e os submódulos; a primeira montagem da imagem demora alguns minutos.
Depois o cache do Docker reutiliza as etapas. Os binários finais são copiados para
`/usr/share/OVMF/OVMF_CODE_4M.fd` e `OVMF_VARS_4M.fd`; o runner e o construtor de template usam esses
caminhos por padrão.

Não patcheamos os IDs PCI da VGA: trocar o vendor/device (Intel/Matrox) fez o Windows não inicializar
o display neste template. A VGA continua `1234:1111`; a option ROM agora tem strings neutras.

Licenças: QEMU GPLv2, SeaBIOS LGPLv3 e EDK2 BSD-2-Clause. Ao distribuir a imagem, mantenha os
avisos e o source/patches correspondentes.

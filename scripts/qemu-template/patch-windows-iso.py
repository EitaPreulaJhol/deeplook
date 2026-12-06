#!/usr/bin/env python3
"""Troca a imagem El Torito EFI do ISO do Windows pela versao "noprompt".

O ISO original nao e alterado: o build copia o arquivo e aplica esta troca na copia. A imagem
efisys_noprompt.bin tem o mesmo tamanho da efisys.bin e evita o "Press any key to boot from
CD or DVD" no primeiro boot, que depende de teclado no OVMF.
"""
import struct
import sys
from pathlib import Path

SECTOR = 2048
BOOT_RECORD = 17
EFI_SECTION = 0x91
BOOT_ENTRY = 0x88


def read(path: Path, offset: int, size: int) -> bytes:
    with path.open("rb") as f:
        f.seek(offset)
        return f.read(size)


def main() -> int:
    if len(sys.argv) != 3:
        print("uso: patch-windows-iso.py <iso> <efisys_noprompt.bin>", file=sys.stderr)
        return 2
    iso = Path(sys.argv[1])
    image = Path(sys.argv[2]).read_bytes()
    vd = read(iso, BOOT_RECORD * SECTOR, SECTOR)
    if vd[0] != 0 or vd[1:6] != b"CD001" or b"EL TORITO" not in vd[7:30]:
        print("ISO sem El Torito", file=sys.stderr)
        return 1
    catalog_lba = struct.unpack_from("<I", vd, 0x47)[0]
    catalog = read(iso, catalog_lba * SECTOR, SECTOR)
    rba = None
    for i in range(0, len(catalog) - 64, 32):
        if catalog[i] == EFI_SECTION and catalog[i + 1] == 0xEF:
            entry = catalog[i + 32 : i + 64]
            if entry[0] == BOOT_ENTRY:
                rba = struct.unpack_from("<I", entry, 8)[0]
                break
    if rba is None:
        for i in range(0, len(catalog) - 32, 32):
            entry = catalog[i : i + 32]
            if entry[0] == BOOT_ENTRY and struct.unpack_from("<I", entry, 8)[0] >= 500:
                rba = struct.unpack_from("<I", entry, 8)[0]
    if rba is None:
        print("entrada EFI nao encontrada", file=sys.stderr)
        return 1
    old = read(iso, rba * SECTOR, len(image))
    if len(old) != len(image):
        print("imagem EFI truncada", file=sys.stderr)
        return 1
    if old == image:
        print(f"imagem EFI em LBA {rba} ja e noprompt")
        return 0
    with iso.open("r+b") as f:
        f.seek(rba * SECTOR)
        f.write(image)
    print(f"imagem EFI em LBA {rba}: prompt removido")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

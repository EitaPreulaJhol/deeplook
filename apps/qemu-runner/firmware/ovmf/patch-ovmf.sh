#!/bin/sh
# Ajusta o fonte do EDK2 antes do build do OVMF:
#   - PCDs de ACPI (BGRT/outras tabelas) deixam de dizer INTEL/EDK2;
#   - vendor/versao de firmware viram Dell/2.18.0 (a versao vem de FIRMWARE_VER no build);
#   - o logo do TianoCore e trocado por um frame preto.
set -eu
EDK2="${1:-/src/edk2}"
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

DEC="$EDK2/MdeModulePkg/MdeModulePkg.dec"
sed -i 's#PcdFirmwareVendor|L"EDK II"#PcdFirmwareVendor|L"Dell Inc."#' "$DEC"
sed -i 's#PcdAcpiDefaultOemId|"INTEL "#PcdAcpiDefaultOemId|"DELL  "#' "$DEC"
sed -i 's#PcdAcpiDefaultOemTableId|0x20202020324B4445#PcdAcpiDefaultOemTableId|0x2020202033425843#' "$DEC"
sed -i 's#PcdAcpiDefaultCreatorId|0x20202020#PcdAcpiDefaultCreatorId|0x4C4C4544#' "$DEC"

cp "$HERE/Logo.bmp" "$EDK2/MdeModulePkg/Logo/Logo.bmp"

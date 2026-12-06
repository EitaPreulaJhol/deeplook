#!/usr/bin/env bash
# Compila o stealth-check.exe (Windows x64) com o MinGW-w64 do host.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CC="${MINGW_CC:-x86_64-w64-mingw32-gcc}"
command -v "$CC" >/dev/null || {
  echo "MinGW-w64 ausente ($CC); instale mingw-w64 para compilar o stealth-check." >&2
  exit 2
}
"$CC" -O2 -Wall -Wextra -o "$HERE/stealth-check.exe" "$HERE/stealth-check.c" \
  -ladvapi32 -liphlpapi -lws2_32
ls -lh "$HERE/stealth-check.exe"

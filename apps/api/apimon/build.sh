#!/bin/sh
# Compila o monitor e o lancador para 32 e 64 bits: sh build.sh <pasta de saida>
set -e
cd "$(dirname "$0")"
out="${1:-out}"
mkdir -p "$out"
flags="-O2 -s -Wall -Wextra -Wno-cast-function-type -Wno-missing-field-initializers -fno-ident -static-libgcc"
for bits in 32 64; do
  cc=x86_64-w64-mingw32-gcc
  [ "$bits" = 64 ] || cc=i686-w64-mingw32-gcc
  hde="minhook/hde/hde$bits.c"
  # --kill-at: sem o sufixo @n nos nomes de 32 bits.
  $cc $flags -shared -Wl,--kill-at -o "$out/wcm$bits.dll" monitor.c minhook/hook.c minhook/buffer.c minhook/trampoline.c "$hde" -lws2_32 -ladvapi32
  $cc $flags -mwindows -o "$out/wcm$bits.exe" launcher.c
done
ls -l "$out"

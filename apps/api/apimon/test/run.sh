#!/bin/sh
# Compila o monitor e a amostra de teste e confere os registros no Wine, em 64 e 32 bits, cada um com
# um filho da outra arquitetura. Num debian:bookworm-slim (instala o que falta):
#   docker run --rm -v "$PWD/apps/api/apimon:/src:ro" debian:bookworm-slim sh /src/test/run.sh
set -e
if ! command -v wine >/dev/null; then
  dpkg --add-architecture i386
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends gcc-mingw-w64-x86-64-win32 gcc-mingw-w64-i686-win32 wine wine64 wine32:i386 >/dev/null
fi
work=$(mktemp -d)
cp -r "$(dirname "$0")/.." "$work/src"
sh "$work/src/build.sh" "$work/bin" >/dev/null
cd "$work/bin"
for bits in 64 32; do
  cc=x86_64-w64-mingw32-gcc
  [ $bits = 64 ] || cc=i686-w64-mingw32-gcc
  $cc -O1 -o sample$bits.exe "$work/src/test/sample.c" -lbcrypt -lws2_32
done
export WINEDEBUG=-all WINEPREFIX="$work/wine"
# O codigo de saida dele varia com a maquina; quem diz se o Wine funciona sao os testes.
timeout 120 wineboot -i >wineboot.txt 2>&1 || { echo "wineboot saiu com $?"; tail -n 5 wineboot.txt; }
timeout 60 wineserver -w || true

fails=0
check() {
  if grep -qF -- "$2" all.txt; then echo "ok    $bits bits: $1"; else echo "FALHA $bits bits: $1"; fails=$((fails + 1)); fi
}
for bits in 64 32; do
  other=$((96 - bits))
  rm -f ./*.log
  timeout 60 wine wcm$bits.exe sample$bits.exe sample$other.exe >launch.txt 2>&1 || { echo "FALHA lancador de $bits bits ($?)"; tail -n 5 launch.txt; fails=$((fails + 1)); }
  # O lancador nao espera a amostra: o total do laco e a ultima linha dela.
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    grep -qs '"total":700' ./*.log && break
    sleep 1
  done
  cat ./*.log > all.txt 2>/dev/null || true
  check 'imagem' "\"bits\":$bits"
  check 'filho da outra arquitetura, também monitorado' "\"bits\":$other"
  check 'mutex do filho' 'FilhoDoTeste'
  check 'texto antes de cifrar' '"a":"BCryptEncrypt","g":[{"n":32,"x":"73656e68613d2273336772336430'
  check 'texto depois de decifrar' '"a":"BCryptDecrypt","g":[{"n":32,"x":"73656e68613d2273336772336430'
  check 'chave' '63686176652d646f2d746573746521'
  check 'arquivo aberto pela biblioteca C' 'pela-crt.txt'
  check 'cofre do navegador' 'Login Data'
  check 'chave do registro' 'VirtualBox Guest Additions'
  check 'conexão' '127.0.0.9:4444'
  check 'chamada feita de código em memória' '"m":1,"a":"CreateMutexA","g":["Global\\DaMemoria"]'
  check 'memória gravada no filho' '{"n":8,"x":"4d5a66616c736f00"}'
  check 'teto por função, com o total' '"a":"GetFileAttributesW","total":700'
  [ "$(grep -c laco all.txt)" = 200 ] || { echo "FALHA $bits bits: teto de 200"; fails=$((fails + 1)); }
done
[ $fails = 0 ] && echo 'monitor de API: tudo ok' || { echo "monitor de API: $fails falha(s)"; exit 1; }

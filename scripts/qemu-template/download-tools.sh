#!/usr/bin/env bash
# Baixa o Sysmon, a configuracao do sysmon-modular, o Autologon e (opcionalmente) pafish/al-khaser.
# O build-windows.sh chama este script quando os arquivos ainda nao existem.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ ! -f "$HERE/Sysmon64.exe" ]]; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  echo "baixando Sysmon..."
  curl -fsSL -o "$tmp/Sysmon.zip" https://download.sysinternals.com/files/Sysmon.zip
  unzip -q "$tmp/Sysmon.zip" Sysmon64.exe -d "$tmp"
  cp "$tmp/Sysmon64.exe" "$HERE/Sysmon64.exe"
fi

if [[ ! -f "$HERE/Autologon64.exe" ]]; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  echo "baixando Autologon..."
  if curl -fsSL -o "$tmp/AutoLogon.zip" https://download.sysinternals.com/files/AutoLogon.zip \
     && unzip -q "$tmp/AutoLogon.zip" Autologon64.exe -d "$tmp"; then
    cp "$tmp/Autologon64.exe" "$HERE/Autologon64.exe"
  else
    echo "aviso: Autologon64.exe nao baixou; o setup mantem o logon como esta" >&2
  fi
fi

if [[ ! -f "$HERE/sysmonconfig.xml" ]]; then
  echo "baixando sysmonconfig.xml (sysmon-modular)..."
  curl -fsSL -o "$HERE/sysmonconfig.xml" \
    https://github.com/olafhartong/sysmon-modular/releases/latest/download/sysmonconfig.xml
fi

# Baseline opcional: se a rede falhar, o template continua sem as ferramentas.
if [[ ! -f "$HERE/pafish64.exe" ]]; then
  echo "baixando pafish64.exe..."
  if ! curl -fsSL -o "$HERE/pafish64.exe" \
    https://github.com/a0rtega/pafish/releases/download/v0.6/pafish64.exe; then
    echo "aviso: pafish64.exe nao baixou; o template segue sem ele" >&2
    rm -f "$HERE/pafish64.exe"
  fi
fi
if [[ ! -f "$HERE/al-khaser_x64.exe" ]]; then
  echo "baixando al-khaser_x64.exe..."
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  if curl -fsSL -o "$tmp/al-khaser_x64.7z" \
      https://github.com/ayoubfaouzi/al-khaser/releases/download/v1.1.0/al-khaser_x64.7z \
     && 7z x -y -p'yug69gG89T98HGUY8y' -o"$tmp" "$tmp/al-khaser_x64.7z" >/dev/null; then
    cp "$tmp/al-khaser_x64.exe" "$HERE/al-khaser_x64.exe"
  else
    echo "aviso: al-khaser_x64.exe nao baixou; o template segue sem ele" >&2
  fi
fi

ls -lh "$HERE/Sysmon64.exe" "$HERE/sysmonconfig.xml"
for f in Autologon64.exe pafish64.exe al-khaser_x64.exe; do
  [[ -f "$HERE/$f" ]] && ls -lh "$HERE/$f"
done

#!/usr/bin/env bash
# Baixa o Sysmon, a configuracao do sysmon-modular, o Autologon e (opcionalmente) pafish/al-khaser.
# O build-windows.sh chama este script quando os arquivos ainda nao existem.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOLS_DIR="${TOOLS_DIR:-$HERE}"
mkdir -p "$TOOLS_DIR"

if [[ ! -f "$TOOLS_DIR/Sysmon64.exe" ]]; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  echo "baixando Sysmon..."
  curl -fsSL -o "$tmp/Sysmon.zip" https://download.sysinternals.com/files/Sysmon.zip
  # O nome dentro do pacote ja mudou de maiusculas para minusculas.
  unzip -qC "$tmp/Sysmon.zip" Sysmon64.exe -d "$tmp"
  cp "$(find "$tmp" -maxdepth 1 -iname Sysmon64.exe | head -n 1)" "$TOOLS_DIR/Sysmon64.exe"
fi

if [[ ! -f "$TOOLS_DIR/Autologon64.exe" ]]; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  echo "baixando Autologon..."
  if curl -fsSL -o "$tmp/AutoLogon.zip" https://download.sysinternals.com/files/AutoLogon.zip \
     && unzip -qC "$tmp/AutoLogon.zip" Autologon64.exe -d "$tmp"; then
    cp "$(find "$tmp" -maxdepth 1 -iname Autologon64.exe | head -n 1)" "$TOOLS_DIR/Autologon64.exe"
  else
    echo "aviso: Autologon64.exe nao baixou; o setup mantem o logon como esta" >&2
  fi
fi

if [[ ! -f "$TOOLS_DIR/sysmonconfig.xml" ]]; then
  echo "baixando sysmonconfig.xml (sysmon-modular)..."
  curl -fsSL -o "$TOOLS_DIR/sysmonconfig.xml" \
    https://github.com/olafhartong/sysmon-modular/releases/latest/download/sysmonconfig.xml
fi

# Baseline opcional: se a rede falhar, o template continua sem as ferramentas.
if [[ ! -f "$TOOLS_DIR/pafish64.exe" ]]; then
  echo "baixando pafish64.exe..."
  if ! curl -fsSL -o "$TOOLS_DIR/pafish64.exe" \
    https://github.com/a0rtega/pafish/releases/download/v0.6/pafish64.exe; then
    echo "aviso: pafish64.exe nao baixou; o template segue sem ele" >&2
    rm -f "$TOOLS_DIR/pafish64.exe"
  fi
fi
if [[ ! -f "$TOOLS_DIR/al-khaser_x64.exe" ]]; then
  echo "baixando al-khaser_x64.exe..."
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  if curl -fsSL -o "$tmp/al-khaser_x64.7z" \
      https://github.com/ayoubfaouzi/al-khaser/releases/download/v1.1.0/al-khaser_x64.7z \
     && 7z x -y -p'yug69gG89T98HGUY8y' -o"$tmp" "$tmp/al-khaser_x64.7z" >/dev/null; then
    cp "$tmp/al-khaser_x64.exe" "$TOOLS_DIR/al-khaser_x64.exe"
  else
    echo "aviso: al-khaser_x64.exe nao baixou; o template segue sem ele" >&2
  fi
fi

ls -lh "$TOOLS_DIR/Sysmon64.exe" "$TOOLS_DIR/sysmonconfig.xml"
for f in Autologon64.exe pafish64.exe al-khaser_x64.exe; do
  [[ -f "$HERE/$f" ]] && ls -lh "$HERE/$f"
done

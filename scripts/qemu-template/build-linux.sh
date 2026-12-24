#!/usr/bin/env bash
# Constroi o template Linux do sandbox: a imagem de nuvem do Ubuntu 24.04 mais o Sysmon, o
# qemu-guest-agent e o que as amostras costumam precisar (setup-linux.sh). Sem ISO nenhuma: tudo
# vem dos repositorios do Ubuntu e da Microsoft. Roda no container sandbox-builder, pelo
# scripts/sandbox-linux.sh.
#
# Variaveis:
#   BUILD_DIR    pasta de trabalho
#   OUT_DIR      pasta dos arquivos finais (disk.qcow2, OVMF_VARS.fd, profile.json)
#   BASE_IMG     imagem de nuvem ja baixada (vazio = baixa e confere o SHA-256)
#   DISK_SIZE    tamanho virtual do disco (padrao 20G)
#   ACCEL        kvm (padrao) ou tcg, muito mais lento
#   HTTP_PROXY_GUEST / PROXY_CA   proxy e CA da rede da empresa, como a VM os ve (opcional)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_DIR="${BUILD_DIR:-/tmp/linuxbuild}"
OUT_DIR="${OUT_DIR:-$BUILD_DIR/out}"
BASE_URL="${BASE_URL:-https://cloud-images.ubuntu.com/releases/noble/release}"
BASE_NAME="ubuntu-24.04-server-cloudimg-amd64.img"
BASE_IMG="${BASE_IMG:-}"
DISK_SIZE="${DISK_SIZE:-20G}"
ACCEL="${ACCEL:-kvm}"
QEMU="${QEMU_BIN:-qemu-system-x86_64}"
QEMU_IMG="${QEMU_IMG:-qemu-img}"
OVMF_VARS="${OVMF_VARS:-/usr/share/OVMF/OVMF_VARS_4M.fd}"
PERSONA_HOSTNAME="${PERSONA_HOSTNAME:-web-01}"
TIMEOUT_S="${TIMEOUT_S:-3600}"

for tool in "$QEMU" "$QEMU_IMG" genisoimage; do
  command -v "$tool" >/dev/null || { echo "$tool ausente" >&2; exit 2; }
done
mkdir -p "$BUILD_DIR" "$OUT_DIR"

if [[ -z "$BASE_IMG" ]]; then
  BASE_IMG="$BUILD_DIR/$BASE_NAME"
  echo "[1/4] conferindo a imagem do Ubuntu"
  SUM="$(curl -fsSL "$BASE_URL/SHA256SUMS" | awk -v n="*$BASE_NAME" '$2 == n {print $1}')"
  [[ -n "$SUM" ]] || { echo "SHA256SUMS sem $BASE_NAME" >&2; exit 2; }
  if ! echo "$SUM  $BASE_IMG" | sha256sum -c --status 2>/dev/null; then
    curl -fL -o "$BASE_IMG" "$BASE_URL/$BASE_NAME"
    echo "$SUM  $BASE_IMG" | sha256sum -c --status || { echo "SHA-256 da imagem nao confere" >&2; exit 2; }
  fi
fi

DISK="$BUILD_DIR/disk.qcow2"
rm -f "$DISK" "$BUILD_DIR/serial.log"
"$QEMU_IMG" create -q -f qcow2 -b "$(realpath "$BASE_IMG")" -F qcow2 "$DISK" "$DISK_SIZE"

echo "[2/4] montando o cloud-init"
SEED="$BUILD_DIR/seed"
rm -rf "$SEED" && mkdir -p "$SEED"
b64() { base64 -w0 "$1"; }
{
  echo '#cloud-config'
  echo 'ssh_pwauth: false'
  echo 'disable_root: true'
  echo 'users: []'
  echo 'write_files:'
  echo '  - {path: /root/setup.sh, permissions: "0700", encoding: b64, content: '"$(b64 "$HERE/setup-linux.sh")"'}'
  if [[ -n "${PROXY_CA:-}" ]]; then
    # So na construcao: o setup-linux.sh tira os dois no fim.
    echo '  - {path: /usr/local/share/ca-certificates/build.crt, encoding: b64, content: '"$(b64 "$PROXY_CA")"'}'
  fi
  if [[ -n "${HTTP_PROXY_GUEST:-}" ]]; then
    printf '  - {path: /etc/apt/apt.conf.d/99build, content: "Acquire::http::Proxy \\"%s\\";\\nAcquire::https::Proxy \\"%s\\";\\n"}\n' \
      "$HTTP_PROXY_GUEST" "$HTTP_PROXY_GUEST"
  fi
  echo 'runcmd:'
  echo '  - update-ca-certificates'
  echo "  - \"PERSONA_HOSTNAME='$PERSONA_HOSTNAME' https_proxy='${HTTP_PROXY_GUEST:-}' http_proxy='${HTTP_PROXY_GUEST:-}' /root/setup.sh > /dev/ttyS0 2>&1; rm -f /root/setup.sh; poweroff\""
} > "$SEED/user-data"
echo "instance-id: template" > "$SEED/meta-data"
genisoimage -quiet -J -R -V cidata -o "$BUILD_DIR/seed.iso" "$SEED"

echo "[3/4] construindo na VM (serial em $BUILD_DIR/serial.log)"
CPU=host; [[ "$ACCEL" == kvm ]] || CPU=max
timeout "$TIMEOUT_S" "$QEMU" -nodefaults -machine "q35,accel=$ACCEL" -cpu "$CPU" -smp 4 -m 4096 \
  -display none -vga std -serial "file:$BUILD_DIR/serial.log" -no-reboot \
  -netdev user,id=n0 -device virtio-net-pci,netdev=n0 \
  -drive "file=$DISK,if=virtio,format=qcow2,cache=unsafe,discard=unmap" \
  -drive "file=$BUILD_DIR/seed.iso,media=cdrom,readonly=on" \
  -device virtio-rng-pci
grep -q '^DEEPLOOK-TEMPLATE-OK' "$BUILD_DIR/serial.log" || {
  echo "a construcao falhou; o fim da serial:" >&2
  tail -n 40 "$BUILD_DIR/serial.log" >&2
  exit 1
}

echo "[4/4] gravando o template"
"$QEMU_IMG" convert -c -O qcow2 "$DISK" "$OUT_DIR/disk.qcow2"
[[ -f "$OVMF_VARS" ]] && cp "$OVMF_VARS" "$OUT_DIR/OVMF_VARS.fd"
cat > "$OUT_DIR/profile.json" <<'JSON'
{
  "os": "linux",
  "cpus": 2,
  "memoryMb": 2048
}
JSON
rm -f "$DISK" "$BUILD_DIR/seed.iso"
ls -lh "$OUT_DIR"

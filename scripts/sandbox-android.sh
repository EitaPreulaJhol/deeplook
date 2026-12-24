#!/usr/bin/env bash
# Constroi e instala o template Android do sandbox (docs/sandbox): BlissOS 15.9 (Android 12L para x86,
# com traducao de ARM). Baixa uns 2 GB. Precisa de Docker, /dev/kvm e internet.
#
#   scripts/sandbox-android.sh            constroi e instala em data/qemu/templates/android
#   scripts/sandbox-android.sh --force    refaz do zero, baixando de novo
#
# Nao mexe no .env nem nos outros templates: o DeepLook escolhe este sozinho para os APKs.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
die() { printf '[sandbox-android] ERRO: %s\n' "$*" >&2; exit 1; }
log() { printf '[sandbox-android] %s\n' "$*"; }

FORCE=0
case "${1:-}" in
  --force) FORCE=1 ;;
  '') ;;
  *) die "opcao desconhecida: $1" ;;
esac
command -v docker >/dev/null || die "docker nao encontrado"
[[ -c /dev/kvm ]] || die "/dev/kvm nao encontrado (a primeira partida precisa de KVM)"

get_env() { [[ -f .env ]] && awk -F= -v k="$1" '$1 == k { sub(/^[^=]*=/, ""); print; exit }' .env | tr -d "\r\"'" || true; }
DATA="${QEMU_DATA_DIR:-$(get_env QEMU_DATA_DIR)}"
DATA="$(realpath -m "${DATA:-./data/qemu}")"
BUILD="$DATA/build/android"
TARGET="$DATA/templates/android"
[[ "$FORCE" -eq 0 ]] || rm -f "$BUILD"/*.iso "$BUILD"/*.xz
mkdir -p "$BUILD" "$TARGET"
# Os containers rodam como uid 1000.
if [[ "$(id -u)" -eq 0 ]]; then chown -R 1000:1000 "$BUILD" "$TARGET"; fi

log "montando o disco"
docker build -q -t deeplook-android-tools -f scripts/qemu-template/android.Dockerfile scripts/qemu-template >/dev/null
docker run --rm --user 1000:1000 -v "$BUILD:/build" -v "$ROOT/scripts/qemu-template:/scripts:ro" \
  deeplook-android-tools bash /scripts/build-android.sh

log "primeira partida (alguns minutos)"
docker compose build qemu-runner
SANDBOX_BUILD_DIR="$BUILD" docker compose --profile sandbox-build run --rm --no-deps -T \
  --entrypoint python3 sandbox-builder /scripts/finish-android.py /build/out

# A troca e por arquivo inteiro: um ambiente aberto agora continua com o disco antigo.
for file in disk.qcow2 OVMF_VARS.fd profile.json; do
  [[ -s "$BUILD/out/$file" ]] || die "faltou $file"
  mv -f "$BUILD/out/$file" "$TARGET/$file"
done
rm -f "$BUILD"/*.iso "$BUILD"/*.xz
log "pronto: $TARGET"
log "abra o sandbox num APK"

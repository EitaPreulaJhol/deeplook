#!/usr/bin/env bash
# Constroi e instala o template Linux do sandbox (docs/sandbox). Sem ISO: a imagem do Ubuntu 24.04 e
# os pacotes vem dos repositorios oficiais. Precisa de Docker, /dev/kvm e internet; leva uns minutos.
#
#   scripts/sandbox-linux.sh            constroi e instala em data/qemu/templates/linux-ubuntu
#   scripts/sandbox-linux.sh --force    refaz do zero, baixando a imagem de novo
#
# Nao mexe no .env nem no template Windows: o DeepLook escolhe o Linux sozinho para as amostras dele.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
die() { printf '[sandbox-linux] ERRO: %s\n' "$*" >&2; exit 1; }
log() { printf '[sandbox-linux] %s\n' "$*"; }

FORCE=0
case "${1:-}" in
  --force) FORCE=1 ;;
  '') ;;
  *) die "opcao desconhecida: $1" ;;
esac
command -v docker >/dev/null || die "docker nao encontrado"
[[ -c /dev/kvm ]] || die "/dev/kvm nao encontrado (a construcao precisa de KVM)"

get_env() { [[ -f .env ]] && awk -F= -v k="$1" '$1 == k { sub(/^[^=]*=/, ""); print; exit }' .env | tr -d "\r\"'" || true; }
DATA="${QEMU_DATA_DIR:-$(get_env QEMU_DATA_DIR)}"
DATA="$(realpath -m "${DATA:-./data/qemu}")"
BUILD="$DATA/build/linux-ubuntu"
TARGET="$DATA/templates/linux-ubuntu"
[[ "$FORCE" -eq 0 ]] || rm -f "$BUILD"/*.img
mkdir -p "$BUILD" "$TARGET"
# O container roda como uid 1000.
if [[ "$(id -u)" -eq 0 ]]; then chown -R 1000:1000 "$BUILD" "$TARGET"; fi

log "construindo a imagem do runner"
docker compose build qemu-runner
log "construindo o template (o progresso fica em $BUILD/serial.log)"
SANDBOX_BUILD_DIR="$BUILD" docker compose --profile sandbox-build run --rm --no-deps -T \
  -e BUILD_DIR=/build -e OUT_DIR=/build/out --entrypoint /bin/bash sandbox-builder /scripts/build-linux.sh

# A troca e por arquivo inteiro: um ambiente aberto agora continua com o disco antigo.
for file in disk.qcow2 OVMF_VARS.fd profile.json; do
  [[ -s "$BUILD/out/$file" ]] || die "faltou $file"
  mv -f "$BUILD/out/$file" "$TARGET/$file"
done
log "pronto: $TARGET"
log "abra o sandbox numa amostra ELF ou num script de shell"

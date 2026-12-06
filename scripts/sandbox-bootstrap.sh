#!/usr/bin/env bash
# Provisiona o sandbox Windows no deploy:
#   - baixa Sysmon/Autologon para um cache gravavel;
#   - constroi o template com o QEMU/OVMF customizados do runner;
#   - valida o guest (persona, Sysmon, QGA, limpeza e DefaultPassword);
#   - instala o template de forma atomica, com backup do anterior;
#   - atualiza o .env e sobe/valida a API e o runner.
#
# Requisitos: Docker + Compose, /dev/kvm e os ISOs fornecidos pelo usuario.
# As ISOs NAO sao baixadas nem redistribuidas por este script.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

log() { printf '[sandbox-bootstrap] %s\n' "$*"; }
warn() { printf '[sandbox-bootstrap] AVISO: %s\n' "$*" >&2; }
die() { printf '[sandbox-bootstrap] ERRO: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Uso: scripts/sandbox-bootstrap.sh [opcoes]

As ISOs podem vir do ambiente ou do .env:
  SANDBOX_WINDOWS_ISO   Windows 10/11 (obrigatorio)
  SANDBOX_VIRTIO_ISO    virtio-win (obrigatorio)

Opcoes:
  --windows-iso PATH    sobrescreve SANDBOX_WINDOWS_ISO
  --virtio-iso PATH     sobrescreve SANDBOX_VIRTIO_ISO
  --build-dir PATH      padrao: ./data/qemu/build
  --tools-dir PATH      padrao: <build-dir>/tools
  --profile ID          perfil em scripts/qemu-template/profiles/<ID>.env
  --profile-file PATH   arquivo de perfil fora do catalogo
  --list-profiles       lista o catalogo e sai
  --persona PATH        sinonimo de --profile-file (compatibilidade)
  --force                refaz o disco/template do zero
  --skip-build           instala o $OUT_DIR existente (sem rebuild)
  --activate             ativa um template ja instalado (sem rebuild nem ISOs)
  --keep-build           mantem build/<profile>/{work,out} depois de instalar
  --no-enable            nao altera o .env
  --no-validate          nao roda a validacao runner/API (read-only)
  --no-start             nao sobe/valida a stack
  -h, --help             esta ajuda

Variaveis opcionais:
  SANDBOX_PERSONA_PASSWORD  senha da persona (vazio = gera e guarda em 600)
  SANDBOX_VALIDATE=0        equivale a --no-validate
  SANDBOX_BUILD_MEM_LIMIT   limite de memoria do build (padrao do compose)
  KVM_GID                   grupo do /dev/kvm (padrao 104)

O build leva dezenas de minutos e exige KVM. Ele e idempotente: sem --force,
reaproveita o cache de ferramentas e o disco de trabalho.
EOF
}

get_env() {
  local key="$1" value="${!1-}"
  if [[ -z "$value" && -f "$ROOT/.env" ]]; then
    value="$(awk -F= -v k="$key" '$1 == k { sub(/^[^=]*=/, ""); print; exit }' "$ROOT/.env")"
    value="${value%$'\r'}"
    value="${value#\"}"; value="${value%\"}"
    value="${value#\'}"; value="${value%\'}"
  fi
  printf '%s' "$value"
}

resolve_path() {
  local path="$1"
  [[ -n "$path" ]] || return 1
  [[ "$path" = /* ]] || path="$ROOT/$path"
  realpath -m "$path"
}

WINDOWS_ISO=""
VIRTIO_ISO=""
BUILD_DIR=""
TOOLS_DIR=""
PROFILE=""
PROFILE_FILE=""
FORCE=0
ENABLE=1
VALIDATE="${SANDBOX_VALIDATE:-1}"
START=1
SKIP_BUILD=0
ACTIVATE=0
INSTALL=1
KEEP_BUILD=0

while (($#)); do
  case "$1" in
    --windows-iso) WINDOWS_ISO="${2:-}"; shift 2 ;;
    --virtio-iso) VIRTIO_ISO="${2:-}"; shift 2 ;;
    --build-dir) BUILD_DIR="${2:-}"; shift 2 ;;
    --tools-dir) TOOLS_DIR="${2:-}"; shift 2 ;;
    --profile) PROFILE="${2:-}"; shift 2 ;;
    --list-profiles)
      for f in "$ROOT"/scripts/qemu-template/profiles/*.env; do
        [[ -f "$f" ]] || continue
        id="$(basename "$f" .env)"
        desc="$(awk -F= '/^PROFILE_DESCRIPTION=/{sub(/^[^=]*=/,""); gsub(/^"|"$/,""); print; exit}' "$f")"
        printf '%-24s %s\n' "$id" "$desc"
      done
      exit 0
      ;;
    --profile-file|--persona) PROFILE_FILE="${2:-}"; shift 2 ;;
    --force) FORCE=1; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --activate) ACTIVATE=1; shift ;;
    --keep-build) KEEP_BUILD=1; shift ;;
    --no-enable) ENABLE=0; shift ;;
    --no-validate) VALIDATE=0; shift ;;
    --no-start) START=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "opcao desconhecida: $1" ;;
  esac
done

command -v docker >/dev/null || die "docker nao encontrado"
docker compose version >/dev/null 2>&1 || die "docker compose nao encontrado"
[[ -c /dev/kvm ]] || die "/dev/kvm nao encontrado (o build precisa de KVM)"
command -v openssl >/dev/null || die "openssl nao encontrado (geracao de senha)"

BUILD_DIR="${BUILD_DIR:-$(get_env SANDBOX_BUILD_DIR)}"
BUILD_DIR="${BUILD_DIR:-./data/qemu/build}"
BUILD_DIR="$(resolve_path "$BUILD_DIR")"
TOOLS_DIR="${TOOLS_DIR:-$(get_env SANDBOX_TOOLS_DIR)}"
TOOLS_DIR="${TOOLS_DIR:-$BUILD_DIR/tools}"
TOOLS_DIR="$(resolve_path "$TOOLS_DIR")"
PROFILE="${PROFILE:-$(get_env SANDBOX_PROFILE)}"
PROFILE="${PROFILE:-$(get_env QEMU_PROFILE)}"
PROFILE="${PROFILE:-dell-precision-5810}"
if [[ -z "$PROFILE_FILE" ]]; then
  PROFILE_FILE="$ROOT/scripts/qemu-template/profiles/$PROFILE.env"
fi
PROFILE_FILE="$(resolve_path "$PROFILE_FILE")"
[[ -f "$PROFILE_FILE" ]] || die "perfil nao encontrado: $PROFILE_FILE"
set -a
# shellcheck disable=SC1090
. "$PROFILE_FILE"
set +a
PROFILE_ID="${PROFILE_ID:-$PROFILE}"
[[ "$PROFILE_ID" =~ ^[a-z0-9][a-z0-9.-]*$ ]] || die "PROFILE_ID invalido: $PROFILE_ID"
PROFILE_VMID="${PROFILE_TEMPLATE_VMID:-1000}"
export PROFILE_ID PROFILE_VMID
log "perfil: $PROFILE_ID ($PROFILE_FILE)"

PROFILE_DIR="$BUILD_DIR/$PROFILE_ID"
WORK_DIR="$PROFILE_DIR/work"
OUT_DIR="$PROFILE_DIR/out"
TEMPLATE_DIR="$ROOT/data/qemu/templates/$PROFILE_ID"
if [[ "$ACTIVATE" -eq 1 ]]; then
  INSTALL=0
  [[ -s "$TEMPLATE_DIR/windows.qcow2" && -s "$TEMPLATE_DIR/OVMF_VARS.fd" ]] || \
    die "template de $PROFILE_ID nao encontrado em $TEMPLATE_DIR"
  log "ativando template existente de $PROFILE_ID"
else
  WINDOWS_ISO="${WINDOWS_ISO:-$(get_env SANDBOX_WINDOWS_ISO)}"
  VIRTIO_ISO="${VIRTIO_ISO:-$(get_env SANDBOX_VIRTIO_ISO)}"
  [[ -n "$WINDOWS_ISO" ]] || die "defina SANDBOX_WINDOWS_ISO ou use --windows-iso"
  [[ -n "$VIRTIO_ISO" ]] || die "defina SANDBOX_VIRTIO_ISO ou use --virtio-iso"
  WINDOWS_ISO="$(resolve_path "$WINDOWS_ISO")"
  VIRTIO_ISO="$(resolve_path "$VIRTIO_ISO")"
  [[ -f "$WINDOWS_ISO" ]] || die "ISO do Windows nao encontrada: $WINDOWS_ISO"
  [[ -f "$VIRTIO_ISO" ]] || die "ISO virtio-win nao encontrada: $VIRTIO_ISO"
fi
STAMP="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$WORK_DIR" "$TOOLS_DIR" "$OUT_DIR" "$TEMPLATE_DIR"
chmod 0775 "$BUILD_DIR" "$PROFILE_DIR" "$WORK_DIR" "$TOOLS_DIR" "$OUT_DIR" 2>/dev/null || true
if [[ "$(id -u)" -eq 0 ]]; then
  chown -R 1000:1000 "$BUILD_DIR" || true
elif [[ "$(id -u)" -ne 1000 ]]; then
  warn "o container do build roda como uid 1000; garanta escrita em $BUILD_DIR"
fi
cp "$PROFILE_FILE" "$PROFILE_DIR/persona.env"

PASSWORD="${SANDBOX_PERSONA_PASSWORD:-}"
if [[ -z "$PASSWORD" ]]; then
  PASSWORD="Aa1!$(openssl rand -hex 12)"
  umask 077
  printf '%s\n' "$PASSWORD" > "$PROFILE_DIR/persona-password"
  umask 022
  chmod 600 "$PROFILE_DIR/persona-password"
fi
export SANDBOX_WINDOWS_ISO="$WINDOWS_ISO"
export SANDBOX_VIRTIO_ISO="$VIRTIO_ISO"
export SANDBOX_BUILD_DIR="$BUILD_DIR"
export SANDBOX_TOOLS_DIR="$TOOLS_DIR"
export SANDBOX_PERSONA_PASSWORD="$PASSWORD"
export SANDBOX_FORCE="$FORCE"

compose() { docker compose --profile sandbox-build "$@"; }

if [[ "$INSTALL" -eq 1 ]]; then
  if [[ "$SKIP_BUILD" -eq 1 ]]; then
    log "usando o build existente em $OUT_DIR (--skip-build)"
  else
    log "construindo a imagem do runner (QEMU/OVMF customizados)"
    docker compose build qemu-runner

    log "baixando Sysmon/Autologon para $TOOLS_DIR"
    compose run --rm --no-deps -T --entrypoint /bin/bash sandbox-builder /scripts/download-tools.sh

    log "construindo o template Windows (pode levar 20-40 min)"
    compose run --rm --no-deps -T \
      -e "FORCE=$FORCE" \
      -e "BUILD_DIR=/build/$PROFILE_ID/work" \
      -e "OUT_DIR=/build/$PROFILE_ID/out" \
      -e "PERSONA_FILE=/build/$PROFILE_ID/persona.env" \
      -e "PERSONA_PASSWORD=$PASSWORD" \
      sandbox-builder /scripts/build-windows.sh
  fi

  [[ -s "$OUT_DIR/windows.qcow2" ]] || die "build nao gerou $OUT_DIR/windows.qcow2"
  [[ -s "$OUT_DIR/OVMF_VARS.fd" ]] || die "build nao gerou $OUT_DIR/OVMF_VARS.fd"

  log "instalando o template de $PROFILE_ID (backup do anterior em .old-$STAMP)"
  if [[ -f "$TEMPLATE_DIR/windows.qcow2" ]]; then
    mv "$TEMPLATE_DIR/windows.qcow2" "$TEMPLATE_DIR/windows.qcow2.old-$STAMP"
  fi
  if [[ -f "$TEMPLATE_DIR/OVMF_VARS.fd" ]]; then
    mv "$TEMPLATE_DIR/OVMF_VARS.fd" "$TEMPLATE_DIR/OVMF_VARS.fd.old-$STAMP"
  fi
  cp --reflink=auto "$OUT_DIR/windows.qcow2" "$TEMPLATE_DIR/windows.qcow2"
  cp --reflink=auto "$OUT_DIR/OVMF_VARS.fd" "$TEMPLATE_DIR/OVMF_VARS.fd"
  if [[ "$(id -u)" -eq 0 ]]; then
    chown 1000:1000 "$TEMPLATE_DIR/windows.qcow2" "$TEMPLATE_DIR/OVMF_VARS.fd"
  fi
  python3 - "$TEMPLATE_DIR/profile.json" "$PROFILE_ID" "${QEMU_STORAGE:-ide}" "${QEMU_NVME_ID:-intel}" "${QEMU_NVME_MODEL:-INTEL SSDPEKKW512G7}" "${QEMU_CHIPSET:-q35}" "${QEMU_MACHINE:-q35}" "${QEMU_CPU_MODEL:-host}" "${QEMU_CPU_FLAGS--hypervisor,kvm=off}" "${QEMU_CPUS:-8}" "${QEMU_CPU_CORES:-${QEMU_CPUS:-8}}" "${QEMU_CPU_THREADS:-1}" "${QEMU_MEMORY_MB:-4096}" "${QEMU_DISK_MODEL:-Samsung SSD 870 EVO 500GB}" "${QEMU_MAC_PREFIX:-B8:2A:72}" "${SMBIOS:-}" <<'PYJSON'
import json
import sys
from pathlib import Path
Path(sys.argv[1]).write_text(json.dumps({
    'id': sys.argv[2],
    'storage': sys.argv[3],
    'nvmeIntel': sys.argv[4] == 'intel',
    'nvmeModel': sys.argv[5],
    'chipset': sys.argv[6],
    'machine': sys.argv[7],
    'cpuModel': sys.argv[8],
    'cpuFlags': sys.argv[9],
    'cpus': int(sys.argv[10]),
    'cpuCores': int(sys.argv[11]),
    'cpuThreads': int(sys.argv[12]),
    'memoryMb': int(sys.argv[13]),
    'diskModel': sys.argv[14],
    'macPrefix': sys.argv[15],
    'smbios': sys.argv[16],
}, indent=2) + '\n')
PYJSON
  if [[ "$(id -u)" -eq 0 ]]; then
    chown 1000:1000 "$TEMPLATE_DIR/profile.json"
  fi
fi

if [[ "$ENABLE" -eq 1 ]]; then
  log "atualizando o .env (backup em .env.bootstrap-backup-$STAMP)"
  [[ -f "$ROOT/.env" ]] || die ".env nao encontrado; copie o .env.example e configure antes"
  RUNNER_PASSWORD="$(get_env QEMU_RUNNER_PASSWORD)"
  case "$RUNNER_PASSWORD" in
    ''|change-me*|troque-*|deeplook*) RUNNER_PASSWORD="$(openssl rand -hex 24)" ;;
  esac
  export BOOTSTRAP_RUNNER_PASSWORD="$RUNNER_PASSWORD"
  export BOOTSTRAP_QEMU_SMBIOS="${SMBIOS:-}"
  export BOOTSTRAP_QEMU_CPUS="${QEMU_CPUS:-8}"
  export BOOTSTRAP_QEMU_CPU_CORES="${QEMU_CPU_CORES:-${QEMU_CPUS:-8}}"
  export BOOTSTRAP_QEMU_CPU_THREADS="${QEMU_CPU_THREADS:-1}"
  export BOOTSTRAP_QEMU_MEMORY="${QEMU_MEMORY_MB:-4096}"
  export BOOTSTRAP_QEMU_MAC="${QEMU_MAC_PREFIX:-B8:2A:72}"
  export BOOTSTRAP_QEMU_DISK="${QEMU_DISK_MODEL:-Samsung SSD 870 EVO 500GB}"
  export BOOTSTRAP_QEMU_MACHINE="${QEMU_MACHINE:-q35}"
  export BOOTSTRAP_QEMU_CPU_MODEL="${QEMU_CPU_MODEL:-host}"
  export BOOTSTRAP_QEMU_CPU_FLAGS="${QEMU_CPU_FLAGS--hypervisor,kvm=off}"
  python3 - "$ROOT/.env" "$STAMP" <<'PY'
import os
import shutil
import sys
from pathlib import Path

path = Path(sys.argv[1])
stamp = sys.argv[2]
updates = {
    'SANDBOX_ENABLED': 'true',
    'QEMU_PROFILE': os.environ['PROFILE_ID'],
    'QEMU_RUNNER_URL': 'http://qemu-runner:8006',
    'QEMU_RUNNER_USER': 'deeplook',
    'QEMU_RUNNER_PASSWORD': os.environ['BOOTSTRAP_RUNNER_PASSWORD'],
    'QEMU_NODE': 'qemu',
    'QEMU_TEMPLATE_VMID': os.environ['PROFILE_VMID'],
    'QEMU_TEMPLATE_PATH': '/var/lib/deeplook/templates/' + os.environ['PROFILE_ID'] + '/windows.qcow2',
    'QEMU_TEMPLATE_VARS': '/var/lib/deeplook/templates/' + os.environ['PROFILE_ID'] + '/OVMF_VARS.fd',
    'QEMU_CPUS': os.environ['BOOTSTRAP_QEMU_CPUS'],
    'QEMU_CPU_CORES': os.environ['BOOTSTRAP_QEMU_CPU_CORES'],
    'QEMU_CPU_THREADS': os.environ['BOOTSTRAP_QEMU_CPU_THREADS'],
    'QEMU_MEMORY_MB': os.environ['BOOTSTRAP_QEMU_MEMORY'],
    'QEMU_SMBIOS': os.environ['BOOTSTRAP_QEMU_SMBIOS'],
    'QEMU_MAC_PREFIX': os.environ['BOOTSTRAP_QEMU_MAC'],
    'QEMU_DISK_MODEL': os.environ['BOOTSTRAP_QEMU_DISK'],
    'QEMU_MACHINE': os.environ['BOOTSTRAP_QEMU_MACHINE'],
    'QEMU_CPU_MODEL': os.environ['BOOTSTRAP_QEMU_CPU_MODEL'],
    'QEMU_CPU_FLAGS': os.environ['BOOTSTRAP_QEMU_CPU_FLAGS'],
    'QEMU_ISO_STORAGE': 'local',
    'QEMU_DATA_DIR': './data/qemu',
    'SANDBOX_CAPTURE_MODE': 'qemu',
}
backup = path.with_name(path.name + '.bootstrap-backup-' + stamp)
shutil.copy2(path, backup)
os.chmod(backup, 0o600)
seen = set()
out = []
for line in path.read_text(encoding='utf-8').splitlines():
    key = line.split('=', 1)[0] if '=' in line and not line.lstrip().startswith('#') else None
    if key in updates:
        out.append(f'{key}={updates[key]}')
        seen.add(key)
    else:
        out.append(line)
for key, value in updates.items():
    if key not in seen:
        out.append(f'{key}={value}')
tmp = path.with_name(path.name + '.tmp-bootstrap')
tmp.write_text('\n'.join(out).rstrip('\n') + '\n', encoding='utf-8')
os.chmod(tmp, 0o600)
os.replace(tmp, path)
print('env atualizado; backup:', backup)
PY
else
  warn ".env nao alterado (--no-enable)"
fi

if [[ "$START" -eq 1 ]]; then
  log "subindo API/runner e conferindo a saude"
  docker compose up -d --wait --wait-timeout 240 api qemu-runner web
  PORT="$(get_env WEB_PORT)"; PORT="${PORT:-8080}"
  URL="http://127.0.0.1:$PORT/api/health/ready"
  for _ in $(seq 1 60); do
    if curl -fsS --max-time 3 "$URL" >/dev/null 2>&1; then break; fi
    sleep 2
  done
  curl -fsS --max-time 3 "$URL" >/dev/null || die "API nao respondeu em $URL"
  if [[ "$VALIDATE" -eq 1 ]]; then
    log "validando o runner e a API pela rede interna (sandbox-real-check --read-only)"
    docker compose run --rm --no-deps --entrypoint node \
      -v "$ROOT:/repo:ro" -w /repo -e DEEPLOOK_BASE=http://api:3000 \
      api /repo/scripts/sandbox-real-check.mjs --read-only || die \
      "template instalado, mas a validacao falhou; veja o backup .old-$STAMP"
  else
    warn "validacao desativada (--no-validate/SANDBOX_VALIDATE=0)"
  fi
fi

# Build work/out e grande (dezenas de GB com varios perfis). Depois de instalar e validar, o
# template em data/qemu/templates e o que importa; --keep-build preserva o material de debug.
if [[ "$INSTALL" -eq 1 && "$KEEP_BUILD" -eq 0 ]]; then
  rm -rf "$WORK_DIR" "$OUT_DIR"
fi

cat <<EOF

[sandbox-bootstrap] concluido
  template: $TEMPLATE_DIR/windows.qcow2
  vars:     $TEMPLATE_DIR/OVMF_VARS.fd
  persona:  $PROFILE_DIR/persona.env
  backup:   $(if [[ -f "$TEMPLATE_DIR/windows.qcow2.old-$STAMP" ]]; then printf '%s' "$TEMPLATE_DIR/windows.qcow2.old-$STAMP"; else printf 'nenhum (primeiro template)'; fi)
  validacao: $([[ "$VALIDATE" -eq 1 && "$START" -eq 1 ]] && printf 'runner/API (read-only)' || printf 'nao executada')

Senha do build (se gerada): $PROFILE_DIR/persona-password (modo 600).
A senha nao e impressa neste terminal.
EOF

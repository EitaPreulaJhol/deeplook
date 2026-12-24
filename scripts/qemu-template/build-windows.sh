#!/usr/bin/env bash
# Constroi o template Windows do sandbox QEMU.
#
# Requisitos no host: qemu-system-x86_64, qemu-img, genisoimage, OVMF (4M) e /dev/kvm.
# O Windows ISO precisa ser o primeiro CD; o autounattend.xml vai num ISO separado, com
# label TOOLS, junto do Sysmon. O virtio-win entra num terceiro CD.
#
# Variaveis:
#   WIN_ISO       ISO do Windows 10/11 (obrigatorio)
#   VIRTIO_ISO    ISO do virtio-win (obrigatorio)
#   BUILD_DIR     pasta de trabalho (padrao /tmp/winbuild)
#   OUT_DIR       pasta dos arquivos finais (padrao $BUILD_DIR/out)
#   DISK_SIZE     tamanho virtual do disco (padrao 64G)
#   VNC_DISPLAY   display VNC local (padrao 2 -> 127.0.0.1:5902)
#   PERSONA_PASSWORD  senha da persona (vazio = gera uma aleatoria)
#   $TOOLS_DIR/extras/  instaladores a mais (Office, navegador, leitor de PDF...), em ordem de nome:
#                 .msi em silencio; .exe com os argumentos de <nome>.exe.args (sem ele, /S)
#   PRODUCT_KEY   chave da edicao do ISO (padrao: a KMS publica da Enterprise LTSC 2021; none = ISO de
#                 avaliacao, que nao usa chave)
#   ACCEL         kvm (padrao) ou tcg, que leva horas
#   GUEST_TIMEOUT_S  quanto esperar a instalacao (padrao 2400)
#   FORCE=1       recria a pasta de trabalho
#
# O script deixa a VM ligada se o QGA nao aparecer; assim da para abrir o VNC e ver onde parou.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOLS_DIR="${TOOLS_DIR:-$HERE}"
PERSONA_FILE="${PERSONA_FILE:-$HERE/persona.env}"
PROFILE_FILE="${PROFILE_FILE:-$PERSONA_FILE}"
export TOOLS_DIR
# Perfil de hardware/persona (SMBIOS, CPU, disco, MAC, persona). O arquivo e um .env sem segredos.
if [[ -f "$PROFILE_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  . "$PROFILE_FILE"
  set +a
fi
PROFILE_ID="${PROFILE_ID:-default}"
WIN_ISO="${WIN_ISO:-}"
VIRTIO_ISO="${VIRTIO_ISO:-}"
BUILD_DIR="${BUILD_DIR:-/tmp/winbuild}"
OUT_DIR="${OUT_DIR:-$BUILD_DIR/out}"
DISK_SIZE="${DISK_SIZE:-64G}"
VNC_DISPLAY="${VNC_DISPLAY:-2}"
QEMU="${QEMU:-qemu-system-x86_64}"
QEMU_IMG="${QEMU_IMG:-qemu-img}"
OVMF_CODE="${OVMF_CODE:-/usr/share/OVMF/OVMF_CODE_4M.fd}"
OVMF_VARS="${OVMF_VARS:-/usr/share/OVMF/OVMF_VARS_4M.fd}"
PRODUCT_KEY="${PRODUCT_KEY:-M7XTQ-FN8P6-TTKYV-9D4CC-J462D}"
export PRODUCT_KEY
ACCEL="${ACCEL:-kvm}"
GUEST_TIMEOUT_S="${GUEST_TIMEOUT_S:-2400}"
[[ "$ACCEL" == kvm ]] || export GUEST_SLOW="${GUEST_SLOW:-6}"
CPU="${QEMU_CPU_MODEL:-${CPU:-host}}"
CPU_FLAGS="${QEMU_CPU_FLAGS:-${CPU_FLAGS--hypervisor,kvm=off}}"
CPUS="${QEMU_CPUS:-8}"
CPU_CORES="${QEMU_CPU_CORES:-$CPUS}"
CPU_THREADS="${QEMU_CPU_THREADS:-1}"
MEMORY_MB="${QEMU_MEMORY_MB:-4096}"
MACHINE="${QEMU_MACHINE:-q35}"
MAC_PREFIX="${QEMU_MAC_PREFIX:-B8:2A:72}"
DISK_MODEL="${QEMU_DISK_MODEL:-Samsung SSD 870 EVO 500GB}"
DISK_SERIAL="${QEMU_DISK_SERIAL:-S6PZNS0T912345}"
STORAGE="${QEMU_STORAGE:-ide}"
NVME_ID="${QEMU_NVME_ID:-intel}"
NVME_MODEL="${QEMU_NVME_MODEL:-INTEL SSDPEKKW512G7}"
# Perfil DMI padrao: Dell Precision 5810. O profile.env pode sobrescrever SMBIOS/CPU/disco/MAC.
SMBIOS="${SMBIOS:-type=0,vendor=Dell Inc.,version=A34,date=05/13/2020;type=1,manufacturer=Dell Inc.,product=Precision Tower 5810,version=1.0,serial=4F2KJ53,sku=0A1B,family=Precision;type=2,manufacturer=Dell Inc.,product=0H4X6N,version=A01,serial=4F2KJ53;type=3,manufacturer=Dell Inc.,version=1.0,serial=4F2KJ53,asset=0A1B;type=4,sock_pfx=CPU0,manufacturer=Intel(R) Corporation,version=Intel(R) Xeon(R) CPU E5-2667 v4 @ 3.20GHz,serial=Not Specified,asset=Not Specified,part=Not Specified,max-speed=3200,current-speed=3200;type=11,value=Dell System;type=17,loc_pfx=DIMM,manufacturer=Samsung,serial=12345678,asset=Not Specified,part=M378A2K43CB1-CTD,speed=2400}"
CPU_ARG="$CPU"
[[ -n "$CPU_FLAGS" ]] && CPU_ARG="$CPU,$CPU_FLAGS"

PERSONA_USER="${PERSONA_USER:-m.souza}"
PERSONA_FULLNAME="${PERSONA_FULLNAME:-Mariana Souza}"
PERSONA_ORG="${PERSONA_ORG:-Meridian Logistics}"
PERSONA_HOSTNAME="${PERSONA_HOSTNAME:-FIN-042}"
PERSONA_TIMEZONE="${PERSONA_TIMEZONE:-Eastern Standard Time}"
PERSONA_LOCALE="${PERSONA_LOCALE:-en-US}"
PERSONA_PASSWORD="${PERSONA_PASSWORD:-Aa1!$(openssl rand -hex 12)}"
export PERSONA_USER PERSONA_FULLNAME PERSONA_ORG PERSONA_HOSTNAME PERSONA_TIMEZONE PERSONA_LOCALE PERSONA_PASSWORD

if [[ -z "$WIN_ISO" || ! -f "$WIN_ISO" ]]; then
  echo "WIN_ISO nao informado ou inexistente" >&2
  exit 2
fi
if [[ -z "$VIRTIO_ISO" || ! -f "$VIRTIO_ISO" ]]; then
  echo "VIRTIO_ISO nao informado ou inexistente" >&2
  exit 2
fi
for file in "$OVMF_CODE" "$OVMF_VARS"; do
  [[ -f "$file" ]] || { echo "OVMF ausente: $file" >&2; exit 2; }
done
command -v "$QEMU" >/dev/null || { echo "qemu-system-x86_64 ausente" >&2; exit 2; }
command -v "$QEMU_IMG" >/dev/null || { echo "qemu-img ausente" >&2; exit 2; }
if command -v genisoimage >/dev/null; then
  MKISO=(genisoimage)
elif command -v xorriso >/dev/null; then
  MKISO=(xorriso -as mkisofs)
else
  echo "genisoimage/xorriso ausente" >&2
  exit 2
fi

if [[ "${FORCE:-0}" == "1" && -d "$BUILD_DIR" ]]; then
  rm -rf "$BUILD_DIR"
fi
mkdir -p "$BUILD_DIR/tools" "$OUT_DIR"

# O boot manager do ISO pergunta "Press any key" no primeiro boot. A imagem El Torito
# efisys_noprompt.bin do proprio ISO evita o prompt; o ISO original fica intocado.
PATCHED_ISO="$BUILD_DIR/windows-noprompt.iso"
if [[ ! -f "$PATCHED_ISO" ]]; then
  NOPROMPT_DIR="$BUILD_DIR/efi-noprompt"
  mkdir -p "$NOPROMPT_DIR"
  if 7z x -y -o"$NOPROMPT_DIR" "$WIN_ISO" 'efi/microsoft/boot/efisys_noprompt.bin' >/dev/null 2>&1; then
    echo "[1/5] preparando copia do ISO sem o prompt de CD"
    cp --reflink=auto "$WIN_ISO" "$PATCHED_ISO"
    python3 "$HERE/patch-windows-iso.py" "$PATCHED_ISO" \
      "$NOPROMPT_DIR/efi/microsoft/boot/efisys_noprompt.bin"
  else
    echo "[1/5] ISO sem efisys_noprompt.bin; mantendo o boot com tecla"
    PATCHED_ISO="$WIN_ISO"
  fi
fi
WIN_ISO="$PATCHED_ISO"

TOOLS_ISO="$BUILD_DIR/tools.iso"
DISK="$BUILD_DIR/disk.qcow2"
VARS="$BUILD_DIR/OVMF_VARS.fd"
QMP="$BUILD_DIR/qmp.sock"
QGA="$BUILD_DIR/qga.sock"
LOG="$BUILD_DIR/qemu.log"

if [[ ! -f "$DISK" ]]; then
  echo "[1/5] criando disco de $DISK_SIZE"
  "$QEMU_IMG" create -f qcow2 "$DISK" "$DISK_SIZE"
else
  echo "[1/5] disco existente: $DISK"
fi
if [[ ! -f "$VARS" ]]; then
  cp "$OVMF_VARS" "$VARS"
fi

echo "[2/5] montando o ISO de ferramentas"
if [[ ! -f "$TOOLS_DIR/Sysmon64.exe" || ! -f "$TOOLS_DIR/sysmonconfig.xml" ]]; then
  TOOLS_DIR="$TOOLS_DIR" "$HERE/download-tools.sh"
fi
# O Autologon e opcional: sem ele o template mantem a senha em texto claro (e o setup avisa).
if [[ ! -f "$TOOLS_DIR/Autologon64.exe" ]]; then
  TOOLS_DIR="$TOOLS_DIR" "$HERE/download-tools.sh" || echo "aviso: Autologon64.exe nao baixou; siga sem o segredo LSA" >&2
fi
python3 - "$HERE/autounattend.xml" "$BUILD_DIR/tools/autounattend.xml" <<'PYXML'
import os
import sys
from pathlib import Path
source, target = sys.argv[1], sys.argv[2]
values = {
    '__PERSONA_USER__': os.environ['PERSONA_USER'],
    '__PERSONA_FULLNAME__': os.environ['PERSONA_FULLNAME'],
    '__PERSONA_ORG__': os.environ['PERSONA_ORG'],
    '__PERSONA_HOSTNAME__': os.environ['PERSONA_HOSTNAME'],
    '__PERSONA_TIMEZONE__': os.environ['PERSONA_TIMEZONE'],
    '__PERSONA_LOCALE__': os.environ['PERSONA_LOCALE'],
    '__PERSONA_PASSWORD__': os.environ['PERSONA_PASSWORD'],
}
text = Path(source).read_text(encoding='utf-8')
key = os.environ['PRODUCT_KEY']
if key == 'none':
    text = text.replace('          <Key>__PRODUCT_KEY__</Key>\n', '')
else:
    text = text.replace('__PRODUCT_KEY__', key)
for key, value in values.items():
    if key not in text:
        raise SystemExit(f'marcador ausente: {key}')
    text = text.replace(key, value)
Path(target).write_text(text, encoding='utf-8')
# O setup le a persona do ISO de ferramentas; nao vai para o disco do template.
Path(os.path.dirname(target), 'persona.txt').write_text(
    '\n'.join([
        f'USER={os.environ["PERSONA_USER"]}',
        f'FULLNAME={os.environ["PERSONA_FULLNAME"]}',
        f'ORG={os.environ["PERSONA_ORG"]}',
        f'HOSTNAME={os.environ["PERSONA_HOSTNAME"]}',
        f'TIMEZONE={os.environ["PERSONA_TIMEZONE"]}',
        f'LOCALE={os.environ["PERSONA_LOCALE"]}',
        f'PASSWORD={os.environ["PERSONA_PASSWORD"]}',
    ]) + '\n', encoding='utf-8')
PYXML
cp "$HERE/setup.ps1" "$TOOLS_DIR/Sysmon64.exe" "$TOOLS_DIR/sysmonconfig.xml" "$BUILD_DIR/tools/"
[[ -f "$TOOLS_DIR/Autologon64.exe" ]] && cp "$TOOLS_DIR/Autologon64.exe" "$BUILD_DIR/tools/"
rm -rf "$BUILD_DIR/tools/extras"
if [[ -d "$TOOLS_DIR/extras" ]]; then
  echo "      programas extras: $(ls "$TOOLS_DIR/extras" | tr '\n' ' ')"
  cp -r "$TOOLS_DIR/extras" "$BUILD_DIR/tools/"
fi
chmod 600 "$BUILD_DIR/tools/persona.txt"
"${MKISO[@]}" -quiet -J -joliet-long -R -V TOOLS -o "$TOOLS_ISO" "$BUILD_DIR/tools"

# Um MAC real (nao 52:54:00) e um UUID fixo para o template. O CPU e o SMBIOS vem de CPU/CPU_FLAGS
# e SMBIOS; o runner usa o mesmo perfil em QEMU_CPU_MODEL/QEMU_CPU_FLAGS/QEMU_SMBIOS.
MAC="$MAC_PREFIX:$(printf '%02X:%02X:%02X' $((RANDOM%256)) $((RANDOM%256)) $((RANDOM%256)))"
UUID="$(cat /proc/sys/kernel/random/uuid)"

ARGS=(
  -nodefaults
  -name "winbuild-${PROFILE_ID},process=winbuild-${PROFILE_ID}"
  -machine "${MACHINE},accel=${ACCEL},smm=on,vmport=off"
  -cpu "$CPU_ARG"
  -smp "${CPUS},sockets=1,cores=${CPU_CORES},threads=${CPU_THREADS}"
  -m "$MEMORY_MB"
  -uuid "$UUID"
  -rtc base=localtime,clock=host,driftfix=slew
  -boot order=d,menu=off
  -vga std
  -device nec-usb-xhci,id=xhci
  -device usb-tablet,bus=xhci.0
  -device usb-kbd,bus=xhci.0
  -device i8042
  -netdev user,id=net0,restrict=on
  -device "e1000e,netdev=net0,mac=$MAC"
  -drive "if=pflash,format=raw,readonly=on,file=$OVMF_CODE"
  -drive "if=pflash,format=raw,file=$VARS"
  -drive "file=$DISK,if=none,id=disk0,format=qcow2,cache=writeback,discard=unmap"
  -drive "file=$WIN_ISO,if=none,id=cd0,media=cdrom,readonly=on"
  -device "ide-cd,drive=cd0,bus=ide.1"
  -drive "file=$TOOLS_ISO,if=none,id=cd1,media=cdrom,readonly=on"
  -device "ide-cd,drive=cd1,bus=ide.2"
  -drive "file=$VIRTIO_ISO,if=none,id=cd2,media=cdrom,readonly=on"
  -device "ide-cd,drive=cd2,bus=ide.3"
  -qmp "unix:$QMP,server=on,wait=off"
  -chardev "socket,path=$QGA,server=on,wait=off,id=qga0"
  -device virtio-serial
  -device "virtserialport,chardev=qga0,name=org.qemu.guest_agent.0"
  -vnc "127.0.0.1:$VNC_DISPLAY"
  -monitor none
  -serial "file:$BUILD_DIR/serial.log"
  -pidfile "$BUILD_DIR/qemu.pid"
)

if [[ "$STORAGE" == "nvme" ]]; then
  NVME_ARGS="nvme,drive=disk0,serial=${DISK_SERIAL}"
  [[ "$NVME_ID" == "intel" ]] && NVME_ARGS="$NVME_ARGS,use-intel-id=on"
  NVME_ARGS="$NVME_ARGS,model=${NVME_MODEL}"
  ARGS+=(-device "$NVME_ARGS")
else
  ARGS+=(-device "ide-hd,drive=disk0,bus=ide.0,model=${DISK_MODEL},serial=${DISK_SERIAL}")
fi

IFS=';' read -r -a SMBIOS_PARTS <<< "$SMBIOS"
for part in "${SMBIOS_PARTS[@]}"; do
  [[ -n "$part" ]] && ARGS+=(-smbios "$part")
done

echo "[3/5] ligando a VM (VNC 127.0.0.1:$((5900 + VNC_DISPLAY)), log $LOG)"
rm -f "$QMP" "$QGA" "$BUILD_DIR/qemu.pid"
"$QEMU" "${ARGS[@]}" >"$LOG" 2>&1 &
QEMU_PID=$!
echo "$QEMU_PID" > "$BUILD_DIR/host.pid"
echo "      qemu pid $QEMU_PID"
sleep 2
kill -0 "$QEMU_PID" 2>/dev/null || { echo "a VM nao ligou:" >&2; cat "$LOG" >&2; exit 1; }

# O CD do Windows pergunta "Press any key"; sem isto o OVMF cai no PXE. Depois do primeiro
# reboot o disco entra pela ordem normal e o CD so espera o timeout.
python3 "$HERE/qmp-key.py" --socket "$QMP" --seconds 180 >/dev/null 2>&1 &
KEY_PID=$!

# Se o guest nao responder, o script sai mas deixa a VM ligada para inspecao.
cleanup_hint() {
  echo "" >&2
  echo "A VM continua ligada para inspecao:" >&2
  echo "  VNC: 127.0.0.1:$((5900 + VNC_DISPLAY))" >&2
  echo "  QMP: $QMP" >&2
  echo "  log: $LOG" >&2
  echo "  pid: $QEMU_PID" >&2
}
trap 'cleanup_hint' ERR

echo "[4/5] esperando o qemu-guest-agent e a sentinela (pode levar 10-30 min)"
python3 "$HERE/qga-wait.py" --socket "$QGA" --timeout "$GUEST_TIMEOUT_S" --validate

echo "[5/5] esperando a VM desligar"
for _ in $(seq 1 120); do
  if ! kill -0 "$QEMU_PID" 2>/dev/null; then break; fi
  sleep 2
done
if kill -0 "$QEMU_PID" 2>/dev/null; then
  echo "a VM nao desligou; mandando system_powerdown pelo QMP" >&2
  python3 - "$QMP" <<'PY'
import json, socket, sys, time
path=sys.argv[1]
s=socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.connect(path)
f=s.makefile('rwb')
f.readline()  # greeting
f.write(b'{"execute":"qmp_capabilities","id":1}\n'); f.flush(); f.readline()
f.write(b'{"execute":"system_powerdown","id":2}\n'); f.flush()
time.sleep(1)
PY
  for _ in $(seq 1 60); do
    if ! kill -0 "$QEMU_PID" 2>/dev/null; then break; fi
    sleep 2
  done
fi
if kill -0 "$QEMU_PID" 2>/dev/null; then
  echo "a VM ainda esta ligada; nao vou converter o disco" >&2
  cleanup_hint
  exit 1
fi

echo "[ok] convertendo o disco para o template"
"$QEMU_IMG" convert -O qcow2 "$DISK" "$OUT_DIR/windows.qcow2"
# O VARS do instalador pode apontar para a midia/entrada de boot errada. O template usa o
# VARS pristino da imagem (ou outro informado), que o teste de boot validou.
cp "${OVMF_TEMPLATE_VARS:-$OVMF_VARS}" "$OUT_DIR/OVMF_VARS.fd"
ls -lh "$OUT_DIR/windows.qcow2" "$OUT_DIR/OVMF_VARS.fd"
echo "Template pronto em $OUT_DIR"
echo "Copie windows.qcow2 e OVMF_VARS.fd para o volume do runner (QEMU_TEMPLATE_PATH/QEMU_TEMPLATE_VARS)."

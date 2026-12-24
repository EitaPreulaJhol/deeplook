#!/usr/bin/env bash
# Monta o template Android do sandbox, num container (scripts/sandbox-android.sh): a imagem do
# BlissOS 15.9 (Android 12L para x86, com traducao de ARM), sem alterar o sistema, e ao lado dela o
# qemu-guest-agent e o Frida. Nada e ligado aqui: a primeira partida, que prepara os aplicativos do
# sistema, fica com o finish-android.py, no container com KVM.
#
# O init da imagem carrega roteiros de <pasta>/scripts: e por ali que o agente entra.
#
# Variaveis:
#   BUILD_DIR   pasta de trabalho
#   OUT_DIR     pasta dos arquivos finais (disk.qcow2, OVMF_VARS.fd, profile.json)
#   ISO         imagem ja baixada (vazio = baixa); o SHA-256 e conferido de todo jeito
#   DATA_GB     espaco para os dados do Android (padrao 12)
set -euo pipefail

BUILD_DIR="${BUILD_DIR:-/build}"
OUT_DIR="${OUT_DIR:-$BUILD_DIR/out}"
DATA_GB="${DATA_GB:-12}"
ISO_NAME=Bliss-Go-v15.9.2-x86_64-OFFICIAL-foss-20241012.iso
ISO_URL="https://downloads.sourceforge.net/project/blissos-x86/Official/BlissOS15/FOSS/Go/$ISO_NAME"
ISO_SHA=839a8a10ac863e9a21f29a679dad82b1a74c6b06d765d84f18a2888d442dd96a
FRIDA=17.9.0
FRIDA_URL="https://github.com/frida/frida/releases/download/$FRIDA/frida-inject-$FRIDA-android-x86_64.xz"
FRIDA_SHA=ae821b7b3f170e3513ac8d9e05b16bf688d642ebfb2e2cba0778ec09bb841d18
ISO="${ISO:-$BUILD_DIR/$ISO_NAME}"
OVMF_VARS="${OVMF_VARS:-/usr/share/OVMF/OVMF_VARS_4M.fd}"

fetch() { # arquivo url sha256
  echo "$3  $1" | sha256sum -c --status 2>/dev/null && return
  curl -fL --retry 5 -o "$1" "$2"
  echo "$3  $1" | sha256sum -c --status || { echo "SHA-256 nao confere: $1" >&2; exit 2; }
}

mkdir -p "$BUILD_DIR" "$OUT_DIR"
echo "[1/4] baixando e conferindo a imagem e o Frida"
fetch "$ISO" "$ISO_URL" "$ISO_SHA"
fetch "$BUILD_DIR/frida.xz" "$FRIDA_URL" "$FRIDA_SHA"

echo "[2/4] separando os arquivos"
work="$BUILD_DIR/work"
rm -rf "$work"
root="$work/root/android"
mkdir -p "$root/scripts" "$root/data" "$root/agent" "$work/iso"
7z x -y -bso0 -bsp0 -o"$work/iso" "$ISO" kernel initrd.img system.sfs
mv "$work/iso/system.sfs" "$root/"
xz -dc "$BUILD_DIR/frida.xz" > "$root/agent/inj"
# O agente e do Debian, com as bibliotecas dele ao lado: o Android tem outra libc.
cp "$(command -v qemu-ga)" "$root/agent/qemu-ga"
ldd "$root/agent/qemu-ga" | awk '/=> \//{print $3} /^\t\/lib64\/ld/{print $1}' | sort -u |
  xargs -I{} cp -L {} "$root/agent/"
cat > "$root/agent/start.sh" <<'SH'
#!/system/bin/sh
# O agente, na porta virtio-serial do runner.
dir=/data/local/.agent
# O coletor que a API deixou: no reinicio pedido na analise, comeca antes dos aplicativos.
[ -x $dir/autostart ] && $dir/autostart &
for i in $(seq 60); do
  for port in /dev/virtio-ports/org.qemu.guest_agent.0 /dev/vport*; do
    [ -c "$port" ] && exec $dir/ld-linux-x86-64.so.2 --library-path $dir $dir/qemu-ga \
      -m virtio-serial -p "$port" -t $dir
  done
  sleep 1
done
SH
# Antes de o Android subir, duas correcoes. O aplicativo analisado nasce esperando os ganchos (am start -D), o que so vale com ro.debuggable=1. O
# init desta imagem forca 0, e uma propriedade ro. nao se troca pelo setprop: o valor (92 bytes) fica
# logo antes do nome, num arquivo do tmpfs. Roda antes de o zygote subir, que e quem a consulta.
# E a traducao de ARM poe o cpuinfo dela sobre o /proc/cpuinfo a cada processo ARM; como o arquivo
# esta na raiz, que se propaga, cada um dobrava as montagens, e o kernel travava em poucos minutos.
# Um ponto de montagem so dele, privado, corta isso.
cat > "$root/agent/early.sh" <<'SH'
#!/system/bin/sh
for f in /dev/__properties__/*; do
  # O grep do Android se perde nesse arquivo binario; o strings, nao.
  at=$(strings -t d "$f" | awk '$2 == "ro.debuggable" { print $1; exit }')
  [ -n "$at" ] && printf 1 | dd of="$f" bs=1 seek=$((at - 92)) conv=notrunc 2>/dev/null
done
for f in /system/etc/cpuinfo.arm*.txt; do
  [ -f "$f" ] && mount -o bind "$f" "$f" && mount -o private none "$f"
done
SH
chmod 755 "$root/agent/"*
# Carregado pelo init da imagem, antes do Android: a pasta do agente vai para os dados, e o servico
# entra num .rc que ja existe (o sistema e somente leitura).
cat > "$root/scripts/90-agent" <<'SH'
if [ ! -d /mnt/$SRC/data/local/.agent ]; then
	remount_rw
	mkdir -p /mnt/$SRC/data/local
	mv /mnt/$SRC/agent /mnt/$SRC/data/local/.agent
fi
rc=system/etc/init/blank_screen.rc
cat $rc > /tmp/agent.rc
cat >> /tmp/agent.rc << 'EOF'

on early-init
    # A animacao de boot, desenhada sem placa de video, ocupa dois nucleos.
    setprop debug.sf.nobootanimation 1

on post-fs-data
    exec u:r:su:s0 root root -- /system/bin/sh /data/local/.agent/early.sh

service vendor.agent /system/bin/sh /data/local/.agent/start.sh
    class late_start
    user root
    group root
    seclabel u:r:su:s0
EOF
mount --bind /tmp/agent.rc $rc
SH

echo "[3/4] montando o disco"
mkfs() { mke2fs -q -t ext4 -L android -O ^metadata_csum_seed,^orphan_file -d "$1" "$2" "$3"; }
size_gb=$((DATA_GB + 3))
rm -f "$work/ext4.img" "$work/esp.img" "$work/disk.img"
mkfs "$work/root" "$work/ext4.img" "${size_gb}G"
truncate -s 128M "$work/esp.img"
mkfs.vfat -F 32 -n ESP "$work/esp.img" >/dev/null
export MTOOLS_SKIP_CHECK=1
mmd -i "$work/esp.img" ::/EFI ::/EFI/BOOT ::/loader ::/loader/entries
mcopy -i "$work/esp.img" /usr/lib/systemd/boot/efi/systemd-bootx64.efi ::/EFI/BOOT/BOOTX64.EFI
mcopy -i "$work/esp.img" "$work/iso/kernel" ::/kernel
mcopy -i "$work/esp.img" "$work/iso/initrd.img" ::/initrd.img
printf 'timeout 0\ndefault android.conf\n' > "$work/loader.conf"
cat > "$work/android.conf" <<'CONF'
title Android
linux /kernel
initrd /initrd.img
options root=/dev/ram0 SRC=/android quiet nomodeset HWACCEL=0 androidboot.selinux=permissive audit=1 audit_backlog_limit=65536
CONF
mcopy -i "$work/esp.img" "$work/loader.conf" ::/loader/loader.conf
mcopy -i "$work/esp.img" "$work/android.conf" ::/loader/entries/android.conf
# GPT: 1 MiB, ESP de 128 MiB, o resto do Android e 1 MiB para a copia da tabela.
truncate -s $((size_gb * 1024 + 130))M "$work/disk.img"
sgdisk -n 1:2048:+128M -t 1:ef00 -n 2:264192:+$((size_gb * 1024))M -t 2:8300 "$work/disk.img" >/dev/null 2>&1
sgdisk -v "$work/disk.img" | grep -q "No problems found"
dd if="$work/esp.img" of="$work/disk.img" bs=1M seek=1 conv=notrunc,sparse status=none
dd if="$work/ext4.img" of="$work/disk.img" bs=1M seek=129 conv=notrunc,sparse status=none

echo "[4/4] gravando o template"
qemu-img convert -c -O qcow2 "$work/disk.img" "$OUT_DIR/disk.qcow2"
cp "$OVMF_VARS" "$OUT_DIR/OVMF_VARS.fd"
cat > "$OUT_DIR/profile.json" <<'JSON'
{
  "os": "android",
  "cpus": 4,
  "memoryMb": 4096
}
JSON
rm -rf "$work"
ls -lh "$OUT_DIR"

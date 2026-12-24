#!/usr/bin/env python3
"""A primeira partida do template Android, com KVM (scripts/sandbox-android.sh).

O Android prepara os aplicativos do sistema na primeira vez que liga; feito aqui, cada ambiente sobe
bem mais depressa. Aproveita e deixa a tela pronta para uma analise: sem assistente, sem bloqueio, sem
animacao e com uma tela inicial escolhida.

    finish-android.py <pasta com disk.qcow2 e OVMF_VARS.fd>
"""
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from importlib import import_module  # noqa: E402

qga = import_module("qga-wait")

QEMU = os.environ.get("QEMU_BIN", "qemu-system-x86_64")
OVMF_CODE = os.environ.get("OVMF_CODE", "/usr/share/OVMF/OVMF_CODE_4M.fd")
ACCEL = os.environ.get("ACCEL", "kvm")
TIMEOUT_S = int(os.environ.get("TIMEOUT_S", "1200"))

SETTINGS = r"""
[ "$(getprop ro.debuggable)" = 1 ] || { echo "ro.debuggable nao foi trocada"; exit 1; }
for f in /system/etc/cpuinfo.arm*.txt; do
  grep " $f $f " /proc/1/mountinfo | grep -q shared: && { echo "o cpuinfo ainda se propaga"; exit 1; }
done
settings put global device_provisioned 1
settings put secure user_setup_complete 1
settings put global window_animation_scale 0
settings put global transition_animation_scale 0
settings put global animator_duration_scale 0
settings put system screen_off_timeout 2147483647
settings put global stay_on_while_plugged_in 7
settings put global package_verifier_user_consent -1
settings put global verifier_verify_adb_installs 0
settings put global hide_error_dialogs 1
locksettings set-disabled true
home=$(cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.HOME | grep -i launcher3 | head -n 1 | tr -d ' ')
[ -n "$home" ] && cmd package set-home-activity "$home"
pm trim-caches 999G
rm -rf /data/tombstones/* /data/anr/* /data/local/tmp/*
logcat -c
echo PRONTO
"""


def shell(sock, script, timeout=60):
    out, _code = qga.run(sock, ["/system/bin/sh", "-c", script], timeout=timeout)
    return out.strip()


def main():
    folder = Path(sys.argv[1])
    work = Path(tempfile.mkdtemp(prefix="android-"))
    sock = str(work / "qga.sock")
    # Numa copia: o UEFI guarda a ordem de inicio com o nome deste disco. No runner o disco tem outro
    # nome, iria para o fim da fila, depois do shell do UEFI, e o Android nao subiria.
    vars_file = work / "OVMF_VARS.fd"
    shutil.copyfile(folder / "OVMF_VARS.fd", vars_file)
    args = [
        QEMU, "-nodefaults", "-machine", f"q35,accel={ACCEL}", "-cpu", "host" if ACCEL == "kvm" else "max",
        "-smp", "4", "-m", "4096", "-display", "none", "-vga", "std",
        "-drive", f"if=pflash,format=raw,readonly=on,file={OVMF_CODE}",
        "-drive", f"if=pflash,format=raw,file={vars_file}",
        "-drive", f"file={folder / 'disk.qcow2'},if=none,id=d0,format=qcow2,cache=unsafe,discard=unmap",
        "-device", "ide-hd,drive=d0,bus=ide.0",
        "-device", "virtio-serial-pci",
        "-chardev", f"socket,path={sock},server=on,wait=off,id=q",
        "-device", "virtserialport,chardev=q,name=org.qemu.guest_agent.0",
        "-netdev", "user,id=n0,restrict=on", "-device", "e1000e,netdev=n0",
    ]
    vm = subprocess.Popen(args)
    try:
        deadline = time.time() + TIMEOUT_S * qga.SLOW
        while time.time() < deadline:
            if vm.poll() is not None:
                print("a VM saiu antes da hora", file=sys.stderr)
                return 1
            try:
                if shell(sock, "getprop sys.boot_completed") == "1":
                    break
            except Exception as exc:  # noqa: BLE001
                print("aguardando o Android: %s" % exc, flush=True)
            time.sleep(5)
        else:
            print("o Android nao terminou de subir", file=sys.stderr)
            return 1
        # O sistema ainda instala e otimiza aplicativos por um tempo depois de dizer que subiu.
        time.sleep(60 * qga.SLOW)
        out = shell(sock, SETTINGS, timeout=180)
        if "PRONTO" not in out:
            print("a preparacao falhou: %s" % out, file=sys.stderr)
            return 1
        shell(sock, "sync; (setsid sh -c 'sleep 2; reboot -p' > /dev/null 2>&1 < /dev/null &); echo ok")
        vm.wait(timeout=180 * qga.SLOW)
        print("primeira partida: ok", flush=True)
        return 0
    finally:
        if vm.poll() is None:
            vm.kill()


if __name__ == "__main__":
    sys.exit(main())

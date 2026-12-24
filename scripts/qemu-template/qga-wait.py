#!/usr/bin/env python3
"""Espera o qemu-guest-agent do template, confere a sentinela e desliga a VM.

Usado pelo build-windows.sh. Fala QGA direto no socket Unix do QEMU (sem dependencia de npm).
"""
import argparse
import base64
import json
import os
import socket
import sys
import time


# Sem KVM, tudo na VM leva muito mais tempo (build com ACCEL=tcg).
SLOW = float(os.environ.get("GUEST_SLOW", "1"))


def qga(path, command, arguments=None, timeout=15):
    timeout *= SLOW
    payload = {"execute": command, "id": 1}
    if arguments is not None:
        payload["arguments"] = arguments
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    sock.connect(path)
    sock.sendall((json.dumps(payload) + "\n").encode())
    buffer = b""
    while b"\n" not in buffer:
        chunk = sock.recv(65536)
        if not chunk:
            break
        buffer += chunk
    sock.close()
    line = buffer.split(b"\n", 1)[0].strip()
    if not line:
        raise RuntimeError("qga sem resposta")
    result = json.loads(line.decode())
    if "error" in result:
        raise RuntimeError(result["error"].get("desc") or str(result["error"]))
    return result.get("return", {})


def ping(path):
    qga(path, "guest-ping", {}, timeout=5)


def run(path, command, timeout=60):
    started = qga(path, "guest-exec", {"path": command[0], "arg": command[1:], "capture-output": True})
    pid = started.get("pid")
    deadline = time.time() + timeout * SLOW
    while time.time() < deadline:
        status = qga(path, "guest-exec-status", {"pid": pid}, timeout=10)
        if status.get("exited"):
            out = status.get("out-data") or ""
            err = status.get("err-data") or ""
            return (
                base64.b64decode(out).decode("utf-8", "replace")
                + base64.b64decode(err).decode("utf-8", "replace"),
                status.get("exitcode"),
            )
        time.sleep(0.5)
    raise RuntimeError("comando nao terminou: " + " ".join(command))


def validate(path):
    """Confere o guest recem-instalado antes de converter o disco em template."""
    script = r'''$ErrorActionPreference = 'SilentlyContinue'
function P($name, $value) { Write-Output ($name + '=' + $value) }
P 'HOST' $env:COMPUTERNAME
P 'USER' ((Get-CimInstance Win32_ComputerSystem).UserName)
P 'TOOLS' (Test-Path 'C:\Tools')
P 'PANTHER' (Test-Path 'C:\Windows\Panther')
P 'DEFPASS' ((Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon' -Name DefaultPassword).DefaultPassword)
P 'SYSMON' ((Get-Service Sysmon64 -ErrorAction SilentlyContinue).Status)
P 'MONCFG' (Test-Path 'C:\ProgramData\Microsoft\Windows\SystemData\WindowsMonitor\monitor.dat')
P 'DEFENDER' ((Get-MpComputerStatus).RealTimeProtectionEnabled)
P 'QGA' ((Get-Service 'QEMU-GA' -ErrorAction SilentlyContinue).DisplayName)
'''
    try:
        out, code = run(path, ["powershell.exe", "-NoProfile", "-Command", script], timeout=120)
    except Exception as exc:  # noqa: BLE001
        print("validacao: %s" % exc, file=sys.stderr)
        return False
    print("validacao do guest:", flush=True)
    print(out.strip(), flush=True)
    if code != 0:
        print("validacao: powershell terminou com %s" % code, file=sys.stderr)
        return False
    values = {}
    for line in out.splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            values[key.strip()] = value.strip()
    failures = []
    if values.get("TOOLS", "").lower() != "false":
        failures.append("C:\\Tools presente")
    if values.get("DEFPASS", ""):
        failures.append("DefaultPassword ainda tem valor")
    if values.get("SYSMON", "").lower() != "running":
        failures.append("Sysmon64 nao esta rodando")
    if values.get("MONCFG", "").lower() != "true":
        failures.append("monitor.dat ausente")
    if values.get("QGA", "") != "Dell Client Management Service":
        failures.append("nome de exibicao do QGA inesperado")
    if values.get("DEFENDER", "").lower() == "true":
        failures.append("o Defender esta com a protecao em tempo real ligada")
    if not values.get("USER"):
        failures.append("nenhum usuario logado")
    if not values.get("HOST"):
        failures.append("hostname vazio")
    if failures:
        print("validacao: " + "; ".join(failures), file=sys.stderr)
        return False
    print("validacao: OK", flush=True)
    return True


def cleanup(path, sentinela):
    script = r'''$ErrorActionPreference = 'SilentlyContinue'
Remove-Item -LiteralPath '__SENTINELA__' -Force
Remove-Item -LiteralPath 'C:\Windows\Panther' -Recurse -Force
Remove-Item -LiteralPath 'C:\Windows\Setup\Scripts' -Recurse -Force
& wevtutil.exe cl 'Microsoft-Windows-Sysmon/Operational'
'CLEAN'
'''.replace('__SENTINELA__', sentinela)
    run(path, ["powershell.exe", "-NoProfile", "-Command", script], timeout=60)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--socket", required=True)
    parser.add_argument("--timeout", type=int, default=1800)
    parser.add_argument("--validate", action="store_true")
    parser.add_argument("--sentinela", default=r"C:\Windows\Temp\winsetup.done")
    args = parser.parse_args()

    deadline = time.time() + args.timeout
    ready = False
    while time.time() < deadline:
        try:
            ping(args.socket)
            ready = True
            print("qemu-guest-agent respondeu", flush=True)
            break
        except Exception as exc:  # noqa: BLE001
            print("aguardando qemu-guest-agent: %s" % exc, flush=True)
            time.sleep(10)
    if not ready:
        print("timeout esperando o qemu-guest-agent", file=sys.stderr)
        return 1

    while time.time() < deadline:
        try:
            out, code = run(args.socket, ["cmd.exe", "/c", "type", args.sentinela], timeout=30)
            if code == 0 and "ready" in out.lower():
                print("sentinela: %s" % out.strip(), flush=True)
                break
            print("sentinela ainda nao existe", flush=True)
        except Exception as exc:  # noqa: BLE001
            print("aguardando sentinela: %s" % exc, flush=True)
        time.sleep(10)
    else:
        print("timeout esperando a sentinela", file=sys.stderr)
        return 1

    # Remove a sentinela e limpa o canal do Sysmon, que registrou os comandos do build.
    try:
        cleanup(args.socket, args.sentinela)
    except Exception as exc:  # noqa: BLE001
        print("limpeza da sentinela falhou: %s" % exc, flush=True)

    # O setup grava a sentinela e reinicia 10 s depois: a primeira conferencia pode cair no reinicio.
    if args.validate:
        for attempt in range(8):
            if validate(args.socket):
                break
            print("nova conferencia em 20 s (a VM pode estar reiniciando)", flush=True)
            time.sleep(20 * SLOW)
        else:
            return 1

    # O Panther pode ser recriado durante o boot; remova de novo imediatamente antes de desligar.
    for _ in range(3):
        try:
            cleanup(args.socket, args.sentinela)
            out, _code = run(
                args.socket,
                ["cmd.exe", "/c", "if exist C:\\Windows\\Panther (echo PRESENT) else (echo ABSENT)"],
                timeout=30,
            )
            if "ABSENT" in out:
                break
        except Exception as exc:  # noqa: BLE001
            print("limpeza final do Panther falhou: %s" % exc, flush=True)
        time.sleep(1)

    # Desliga pelo agente; se ele nao responder, o script bash faz system_powerdown pelo QMP.
    try:
        qga(args.socket, "guest-shutdown", {"mode": "powerdown"}, timeout=10)
        print("guest-shutdown enviado", flush=True)
    except Exception as exc:  # noqa: BLE001
        print("guest-shutdown falhou: %s" % exc, flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())

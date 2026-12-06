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


def qga(path, command, arguments=None, timeout=15):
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
    deadline = time.time() + timeout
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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--socket", required=True)
    parser.add_argument("--timeout", type=int, default=1800)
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
        run(
            args.socket,
            [
                "cmd.exe",
                "/c",
                "del /f /q %s & rmdir /s /q C:\\Windows\\Panther & rmdir /s /q C:\\Windows\\Setup\\Scripts & wevtutil cl Microsoft-Windows-Sysmon/Operational" % args.sentinela,
            ],
            timeout=60,
        )
    except Exception as exc:  # noqa: BLE001
        print("limpeza da sentinela falhou: %s" % exc, flush=True)

    # Desliga pelo agente; se ele nao responder, o script bash faz system_powerdown pelo QMP.
    try:
        qga(args.socket, "guest-shutdown", {"mode": "powerdown"}, timeout=10)
        print("guest-shutdown enviado", flush=True)
    except Exception as exc:  # noqa: BLE001
        print("guest-shutdown falhou: %s" % exc, flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())

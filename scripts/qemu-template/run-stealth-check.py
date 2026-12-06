#!/usr/bin/env python3
"""Roda o stealth-check.exe dentro do guest e imprime o inventario.

Uso (com o ambiente rodando):
  python3 scripts/qemu-template/run-stealth-check.py \
    --socket data/qemu/vms/<vmid>/qga.sock

O exe e copiado para C:\\Tools\\DeepLook durante o build do template. Para uma VM antiga sem ele,
copie o arquivo com QGA `guest-file-open`/`guest-file-write` ou rode o build de novo.
"""
import argparse
import base64
import json
import socket
import sys
import time


def qga(path, command, arguments=None, timeout=30):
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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--socket", required=True)
    parser.add_argument("--exe", default=r"C:\Tools\DeepLook\stealth-check.exe")
    parser.add_argument("--timeout", type=int, default=180)
    args = parser.parse_args()

    started = qga(
        args.socket,
        "guest-exec",
        {"path": args.exe, "arg": [], "capture-output": True},
    )
    pid = started.get("pid")
    deadline = time.time() + args.timeout
    while time.time() < deadline:
        status = qga(args.socket, "guest-exec-status", {"pid": pid}, timeout=30)
        if status.get("exited"):
            out = base64.b64decode(status.get("out-data") or "").decode("utf-8", "replace")
            err = base64.b64decode(status.get("err-data") or "").decode("utf-8", "replace")
            sys.stdout.write(out)
            if err:
                sys.stderr.write(err)
            return status.get("exitcode", 0)
        time.sleep(0.5)
    print("timeout esperando o stealth-check", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())

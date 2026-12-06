#!/usr/bin/env python3
"""Roda o stealth-check.exe dentro do guest e imprime o inventario.

Uso (com o ambiente rodando):
  python3 scripts/qemu-template/run-stealth-check.py \
    --socket data/qemu/vms/<vmid>/qga.sock

O executavel local (scripts/qemu-template/stealth-check.exe) e enviado por QGA para um
diretorio temporario do guest, executado e apagado. Nada fica instalado no template; para
uma VM antiga que ainda tenha o arquivo em C:\\Tools\\DeepLook, use --exe com o caminho.
"""
import argparse
import base64
import json
import os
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


def upload(path, local, remote):
    handle = qga(path, "guest-file-open", {"path": remote, "mode": "wb"})["handle"]
    try:
        with open(local, "rb") as source:
            while True:
                chunk = source.read(64 * 1024)
                if not chunk:
                    break
                qga(
                    path,
                    "guest-file-write",
                    {"handle": handle, "buf-b64": base64.b64encode(chunk).decode("ascii")},
                )
    finally:
        qga(path, "guest-file-close", {"handle": handle})


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    parser = argparse.ArgumentParser()
    parser.add_argument("--socket", required=True)
    parser.add_argument("--exe", default=os.path.join(here, "stealth-check.exe"))
    parser.add_argument("--timeout", type=int, default=180)
    args = parser.parse_args()

    remote = args.exe
    uploaded = os.path.isfile(args.exe)
    if uploaded:
        remote = r"C:\Windows\Temp\st-%d.exe" % int(time.time() * 1000)
        print("enviando %s para %s" % (args.exe, remote), flush=True)
        upload(args.socket, args.exe, remote)

    started = qga(
        args.socket,
        "guest-exec",
        {"path": remote, "arg": [], "capture-output": True},
    )
    pid = started.get("pid")
    deadline = time.time() + args.timeout
    code = 1
    while time.time() < deadline:
        status = qga(args.socket, "guest-exec-status", {"pid": pid}, timeout=30)
        if status.get("exited"):
            out = base64.b64decode(status.get("out-data") or "").decode("utf-8", "replace")
            err = base64.b64decode(status.get("err-data") or "").decode("utf-8", "replace")
            sys.stdout.write(out)
            if err:
                sys.stderr.write(err)
            code = status.get("exitcode", 0)
            break
        time.sleep(0.5)
    else:
        print("timeout esperando o stealth-check", file=sys.stderr)

    if uploaded:
        try:
            qga(
                args.socket,
                "guest-exec",
                {
                    "path": "cmd.exe",
                    "arg": ["/c", "del", "/f", "/q", remote],
                    "capture-output": False,
                },
            )
        except Exception as exc:  # noqa: BLE001
            print("aviso: nao apaguei %s: %s" % (remote, exc), file=sys.stderr)
    return code


if __name__ == "__main__":
    sys.exit(main())

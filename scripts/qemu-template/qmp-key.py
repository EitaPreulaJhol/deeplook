#!/usr/bin/env python3
"""Martela uma tecla pelo QMP por alguns segundos.

O ISO do Windows mostra "Press any key to boot from CD or DVD..." no primeiro boot. Sem uma
tecla, o OVMF cai no PXE e a instalacao nao comeca. Depois do primeiro reboot, a ordem de boot
normal (disco) assume e o CD nao atrapalha.
"""
import argparse
import json
import socket
import time


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--socket", required=True)
    parser.add_argument("--seconds", type=int, default=25)
    parser.add_argument("--key", default="spc")
    args = parser.parse_args()

    deadline = time.time() + 60
    while True:
        try:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.settimeout(5)
            sock.connect(args.socket)
            break
        except OSError:
            if time.time() > deadline:
                raise
            time.sleep(0.5)

    stream = sock.makefile("rwb")
    stream.readline()  # greeting
    stream.write(b'{"execute":"qmp_capabilities","id":1}\n')
    stream.flush()
    stream.readline()

    end = time.time() + args.seconds
    message_id = 2
    while time.time() < end:
        payload = {
            "execute": "input-send-event",
            "arguments": {
                "events": [
                    {"type": "key", "data": {"down": True, "key": {"type": "qcode", "data": args.key}}},
                    {"type": "key", "data": {"down": False, "key": {"type": "qcode", "data": args.key}}},
                ]
            },
            "id": message_id,
        }
        message_id += 1
        stream.write((json.dumps(payload) + "\n").encode())
        stream.flush()
        # Le a resposta sem bloquear o loop; o QMP mantem a ordem.
        sock.settimeout(1)
        try:
            stream.readline()
        except OSError:
            pass
        time.sleep(0.4)
    sock.close()


if __name__ == "__main__":
    main()

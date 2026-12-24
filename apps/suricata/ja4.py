"""JA4 do cliente TLS, tirado do ClientHello no pcap (o Suricata 7 so calcula o JA3).

A especificacao e publica (FoxIO, github.com/FoxIO-LLC/ja4; a parte do cliente TLS e BSD de 3
clausulas). So o TLS sobre TCP: o QUIC fica de fora. O pcap vem de uma VM com malware: tudo tem teto
e um pacote torto e so ignorado.
"""

import hashlib
import socket
import struct

# Um ClientHello com chave pos-quantica passa de um pacote; nada legitimo passa disto.
MAX_HELLO = 1 << 16
MAX_FLOWS = 20000
VERSIONS = {0x0304: "13", 0x0303: "12", 0x0302: "11", 0x0301: "10", 0x0300: "s3", 0x0002: "s2"}


def _grease(value):
    return value & 0x0F0F == 0x0A0A and value >> 8 == value & 0xFF


def _digest(text):
    return hashlib.sha256(text.encode()).hexdigest()[:12] if text else "0" * 12


def _u16s(data):
    return [v[0] for v in struct.iter_unpack(">H", data[: len(data) & ~1])]


def ja4(hello):
    """O JA4 de um corpo de ClientHello (sem os cabecalhos do registro e do handshake)."""
    version = struct.unpack_from(">H", hello, 0)[0]
    at = 34
    at += 1 + hello[at]
    size = struct.unpack_from(">H", hello, at)[0]
    ciphers = [c for c in _u16s(hello[at + 2 : at + 2 + size]) if not _grease(c)]
    at += 2 + size
    at += 1 + hello[at]
    extensions, signatures, alpn, sni = [], [], "00", False
    end = min(len(hello), at + 2 + struct.unpack_from(">H", hello, at)[0]) if at + 2 <= len(hello) else at
    at += 2
    while at + 4 <= end:
        kind, size = struct.unpack_from(">HH", hello, at)
        body = hello[at + 4 : at + 4 + size]
        at += 4 + size
        if _grease(kind):
            continue
        extensions.append(kind)
        if kind == 0:
            sni = True
        elif kind == 13:
            signatures = [v for v in _u16s(body[2:]) if not _grease(v)]
        elif kind == 16 and len(body) > 3 and body[2]:
            first = body[3 : 3 + body[2]]
            ends = first[:1] + first[-1:]
            # Fora de letras e numeros, valem o primeiro e o ultimo digito em hexadecimal.
            alpn = ends.decode() if ends.isalnum() and ends.isascii() else first.hex()[0] + first.hex()[-1]
        elif kind == 43:
            known = [v for v in _u16s(body[1:]) if not _grease(v)]
            version = max(known, default=version)
    parts = ",".join(sorted(f"{e:04x}" for e in extensions if e not in (0, 16)))
    if parts and signatures:
        parts += "_" + ",".join(f"{v:04x}" for v in signatures)
    return (
        f"t{VERSIONS.get(version, '00')}{'d' if sni else 'i'}"
        f"{min(len(ciphers), 99):02d}{min(len(extensions), 99):02d}{alpn}"
        f"_{_digest(','.join(sorted(f'{c:04x}' for c in ciphers)))}_{_digest(parts)}"
    )


def _packets(pcap):
    """(tipo de enlace, quadro) de um pcap classico; o pcapng fica sem JA4."""
    order = {b"\xd4\xc3\xb2\xa1": "<", b"\xa1\xb2\xc3\xd4": ">"}.get(pcap[:4])
    if not order:
        return
    link = struct.unpack_from(order + "I", pcap, 20)[0]
    at = 24
    while at + 16 <= len(pcap):
        size = struct.unpack_from(order + "I", pcap, at + 8)[0]
        yield link, pcap[at + 16 : at + 16 + size]
        at += 16 + size


def _tcp(link, frame):
    """(origem, porta, destino, porta, sequencia, SYN, dados) do quadro, ou None."""
    at = 0
    if link == 1:
        kind, at = struct.unpack_from(">H", frame, 12)[0], 14
        while kind in (0x8100, 0x88A8):
            kind, at = struct.unpack_from(">H", frame, at + 2)[0], at + 4
        if kind not in (0x0800, 0x86DD):
            return None
    elif link != 101:
        return None
    if frame[at] >> 4 == 4:
        if frame[at + 9] != 6:
            return None
        end = at + struct.unpack_from(">H", frame, at + 2)[0]
        src, dst = (socket.inet_ntop(socket.AF_INET, frame[at + i : at + i + 4]) for i in (12, 16))
        at += (frame[at] & 15) * 4
    else:
        if frame[at + 6] != 6:
            return None
        end = at + 40 + struct.unpack_from(">H", frame, at + 4)[0]
        src, dst = (socket.inet_ntop(socket.AF_INET6, frame[at + i : at + i + 16]) for i in (8, 24))
        at += 40
    sport, dport, seq = struct.unpack_from(">HHI", frame, at)
    return src, sport, dst, dport, seq, bool(frame[at + 13] & 2), frame[at + (frame[at + 12] >> 4) * 4 : end]


def _hello(data):
    """O corpo do ClientHello, juntando os registros TLS; None = nao e, False = falta um pedaco."""
    body, at = b"", 0
    while True:
        if len(data) < at + 5:
            return False if data[at : at + 1] in (b"", b"\x16") else None
        if data[at] != 22 or data[at + 1] != 3:
            return None
        size = struct.unpack_from(">H", data, at + 3)[0]
        body += data[at + 5 : at + 5 + size]
        at += 5 + size
        if body[:1] not in (b"", b"\x01"):
            return None
        if len(body) >= 4 and len(body) >= 4 + int.from_bytes(body[1:4], "big"):
            return body[4 : 4 + int.from_bytes(body[1:4], "big")]
        if len(data) < at:
            return False


def client_hellos(pcap):
    """{(origem, porta, destino, porta): JA4} das conexoes TLS do pcap."""
    found, flows, done = {}, {}, set()
    for link, frame in _packets(pcap):
        try:
            packet = _tcp(link, frame)
        except (IndexError, struct.error, ValueError):
            continue
        if not packet:
            continue
        key, seq, syn, data = packet[:4], packet[4], packet[5], packet[6]
        if syn:
            # Porta reaproveitada: vale a conexao nova.
            flows[key] = {"next": (seq + 1) & 0xFFFFFFFF, "data": b"", "later": {}}
            done.discard(key)
            continue
        if key in done or not data:
            continue
        flow = flows.get(key)
        if not flow:
            if len(flows) >= MAX_FLOWS:
                continue
            flow = flows[key] = {"next": seq, "data": b"", "later": {}}
        flow["later"][seq] = data
        while (piece := flow["later"].pop(flow["next"], None)) is not None:
            flow["data"] += piece
            flow["next"] = (flow["next"] + len(piece)) & 0xFFFFFFFF
        hello = _hello(flow["data"]) if flow["data"] else False
        if hello is False and len(flow["data"]) < MAX_HELLO and len(flow["later"]) < 64:
            continue
        done.add(key)
        flows.pop(key, None)
        if hello:
            try:
                found[key] = ja4(hello)
            except (IndexError, struct.error):
                pass
    return found

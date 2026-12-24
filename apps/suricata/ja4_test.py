"""O JA4 (ja4.py) contra o exemplo publicado na especificacao. Roda na imagem (tests/images.mjs)."""

import struct

from ja4 import client_hellos, ja4

EXPECTED = "t13d1516h2_8daaf6152771_e5627efa2ab1"


def u16(*values):
    return b"".join(struct.pack(">H", v) for v in values)


# Um Chrome, com os valores GREASE que nao contam.
CIPHERS = [
    0x0A0A, 0x1301, 0x1302, 0x1303, 0xC02B, 0xC02F, 0xC02C, 0xC030,
    0xCCA9, 0xCCA8, 0xC013, 0xC014, 0x009C, 0x009D, 0x002F, 0x0035,
]  # fmt: skip
SIGNATURES = [0x0403, 0x0804, 0x0401, 0x0503, 0x0805, 0x0501, 0x0806, 0x0601]
BODIES = {
    0x0000: b"\0\6\0\0\3a.b",
    0x0010: b"\0\x0c\2h2\x08http/1.1",
    0x000D: u16(16) + u16(*SIGNATURES),
    0x002B: b"\6" + u16(0x2A2A, 0x0304, 0x0303),
    0x0015: b"\0" * 40,
}
KINDS = [
    0x1A1A, 0x001B, 0x0000, 0x0033, 0x0010, 0x4469, 0x0017, 0x002D, 0x000D,
    0x0005, 0x0023, 0x0012, 0x002B, 0xFF01, 0x000B, 0x000A, 0x0015,
]  # fmt: skip
extensions = b"".join(u16(k, len(BODIES.get(k, b""))) + BODIES.get(k, b"") for k in KINDS)
hello = (
    u16(0x0303) + b"\0" * 32 + b"\0" + u16(len(CIPHERS) * 2) + u16(*CIPHERS) + b"\1\0"
    + u16(len(extensions)) + extensions
)  # fmt: skip
assert ja4(hello) == EXPECTED, ja4(hello)

handshake = b"\1" + len(hello).to_bytes(3, "big") + hello
record = b"\x16\3\1" + u16(len(handshake)) + handshake


def packet(seq, flags, data, v6=False):
    tcp = struct.pack(">HHIIBBHHH", 5000, 443, seq, 0, 0x50, flags, 0, 0, 0) + data
    if v6:
        ip = struct.pack(">IHBB", 6 << 28, len(tcp), 6, 64) + b"\0" * 15 + b"\1" + b"\0" * 15 + b"\2"
        return b"\0" * 12 + u16(0x86DD) + ip + tcp
    ip = struct.pack(">BBHHHBBH", 0x45, 0, 20 + len(tcp), 0, 0, 64, 6, 0) + bytes([10, 0, 0, 2, 1, 2, 3, 4])
    return b"\0" * 12 + u16(0x0800) + ip + tcp


def capture(packets):
    head = struct.pack("<IHHiIII", 0xA1B2C3D4, 2, 4, 0, 0, 65535, 1)
    return head + b"".join(struct.pack("<IIII", 0, 0, len(p), len(p)) + p for p in packets)


# Em tres pedacos, fora de ordem, com um repetido e um pacote cortado no meio.
for v6 in (False, True):
    found = client_hellos(
        capture(
            [
                packet(9, 2, b"", v6),
                packet(260, 16, record[250:], v6),
                packet(10, 16, record[:100], v6),
                packet(10, 16, record[:100], v6),
                packet(110, 16, record[100:250], v6),
                b"\0" * 5,
            ]
        )
    )
    assert list(found.values()) == [EXPECTED], found
# HTTP comum nao e TLS.
assert client_hellos(capture([packet(9, 2, b""), packet(10, 16, b"GET / HTTP/1.1\r\n\r\n")])) == {}
print("ok")

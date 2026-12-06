import { deflateSync } from 'node:zlib';

/** CRC32 da especificacao PNG. */
const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/** PPM binario (P6, 8 bits) -> PNG RGB. O QMP screendump grava PPM. */
export function ppmToPng(ppm: Buffer): Buffer {
  let offset = 0;
  const token = (): string => {
    while (offset < ppm.length) {
      const byte = ppm[offset];
      if (byte === 0x23) {
        while (offset < ppm.length && ppm[offset] !== 0x0a) offset++;
      } else if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) {
        offset++;
      } else break;
    }
    const start = offset;
    while (offset < ppm.length) {
      const byte = ppm[offset];
      if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === 0x23) break;
      offset++;
    }
    return ppm.subarray(start, offset).toString('ascii');
  };

  const magic = token();
  if (magic !== 'P6') throw new Error(`screendump nao e PPM P6 (${magic.slice(0, 8)})`);
  const width = Number(token());
  const height = Number(token());
  const max = Number(token());
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('PPM com dimensoes invalidas');
  }
  if (max !== 255) throw new Error(`PPM com maxval ${max} (so 255)`);
  // Depois do ultimo token ha exatamente um byte de separacao.
  if (
    ppm[offset] === 0x0a ||
    ppm[offset] === 0x0d ||
    ppm[offset] === 0x20 ||
    ppm[offset] === 0x09
  ) {
    offset++;
  }
  const pixels = ppm.subarray(offset);
  const rowBytes = width * 3;
  if (pixels.length < rowBytes * height) {
    throw new Error(`PPM truncado: ${pixels.length} de ${rowBytes * height} bytes`);
  }

  // Filtro 0 (None) em cada linha.
  const raw = Buffer.alloc((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (rowBytes + 1)] = 0;
    pixels.copy(raw, y * (rowBytes + 1) + 1, y * rowBytes, (y + 1) * rowBytes);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

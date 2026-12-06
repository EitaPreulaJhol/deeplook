import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';

import { ppmToPng } from '../src/png';

const ppm = (w: number, h: number, pixels: Buffer) =>
  Buffer.concat([Buffer.from(`P6\n${w} ${h}\n255\n`, 'ascii'), pixels]);

test('PPM P6 vira PNG RGB com os mesmos pixels', () => {
  const png = ppmToPng(ppm(2, 1, Buffer.from([255, 0, 0, 0, 255, 0])));
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR');
  assert.equal(png.readUInt32BE(16), 2);
  assert.equal(png.readUInt32BE(20), 1);
  // IDAT: um byte de filtro (0) + 2 pixels RGB.
  const idatLength = png.readUInt32BE(33);
  assert.equal(png.subarray(37, 41).toString('ascii'), 'IDAT');
  const raw = inflateSync(png.subarray(41, 41 + idatLength));
  assert.deepEqual([...raw], [0, 255, 0, 0, 0, 255, 0]);
});

test('PPM invalido e recusado', () => {
  assert.throws(() => ppmToPng(Buffer.from('P3\n1 1\n255\n0 0 0\n')), /P6/);
  assert.throws(() => ppmToPng(Buffer.from('P6\n2 2\n255\n\x00')), /truncado/);
});

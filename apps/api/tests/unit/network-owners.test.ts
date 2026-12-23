import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type OwnerEvent, ownersOf, withOwners } from '../../src/lib/network-owners';
import { buildSampleTree } from '../../src/lib/sample-tree';

// O processo de cada conexao do pcap (lib/network-owners.ts): Sysmon x Suricata pelo destino.

const time = new Date('2026-11-13T12:00:00Z');
const tree = buildSampleTree(
  [{ eventId: 1, time, data: { ProcessGuid: 'a', Image: 'D:\\fatura.exe', CommandLine: 'x' } }],
  'fatura.exe',
);
const ev = (
  eventId: number,
  guid: string,
  image: string,
  data: OwnerEvent['data'],
): OwnerEvent => ({
  eventId,
  time,
  image,
  processGuid: guid,
  data,
});
const net = (guid: string, image: string, DestinationIp: string, DestinationPort: string) =>
  ev(3, guid, image, { DestinationIp, DestinationPort });

test('conexão, DNS e arquivo ganham o processo; sem evento, lista vazia', () => {
  const owners = ownersOf(
    [
      net('a', 'D:\\fatura.exe', '203.0.113.7', '443'),
      net('w', 'C:\\Windows\\System32\\svchost.exe', '203.0.113.7', '443'),
      net('a', 'D:\\fatura.exe', '203.0.113.7', '443'),
      net('a', 'D:\\fatura.exe', '2001:db8:0:0:0:0:0:1', '80'),
      ev(22, 'a', 'D:\\fatura.exe', { QueryName: 'C2.evil.example' }),
    ],
    tree,
  );
  const mine = { image: 'fatura.exe', sample: true };
  const out = withOwners(
    {
      alertsTotal: 0,
      tls: [{ dst: '203.0.113.7:443' }, { dst: '203.0.113.7:8443' }],
      flows: [{ dst: '2001:0db8:0000:0000:0000:0000:0000:0001:80' }],
      dns: [{ name: 'c2.evil.example' }],
      files: [{ src: '203.0.113.7:443', dst: '10.10.0.2:49711' }],
    },
    owners,
  ) as unknown as Record<string, { by: unknown }[]>;
  const both = [mine, { image: 'svchost.exe', sample: false }];
  assert.deepEqual(
    out.tls.map((x) => x.by),
    [both, []],
  );
  assert.deepEqual(out.flows[0].by, [mine]);
  assert.deepEqual(out.dns[0].by, [mine]);
  assert.deepEqual(out.files[0].by, both);
  assert.equal(out.alertsTotal, 0);
});

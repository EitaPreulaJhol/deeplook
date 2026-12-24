import { describe as suite, expect, it } from 'vitest';

import type { SandboxTimelineEvent, TimelineKind } from '../api/types';
import { base, describe } from './sandboxEvents';

const ev = (kind: TimelineKind, detail: SandboxTimelineEvent['detail']): SandboxTimelineEvent => ({
  time: '2026-12-24T01:00:00.000Z',
  kind,
  image: 'C:\\Users\\a\\x.exe',
  pid: 1,
  sample: true,
  detail,
});

suite('eventos do sandbox', () => {
  it('o nome do programa, no Windows e no Linux', () => {
    expect(base('C:\\Windows\\System32\\cmd.exe')).toBe('cmd.exe');
    expect(base('/usr/bin/curl')).toBe('curl');
    expect(base('com.teste.banco')).toBe('com.teste.banco');
    expect(base(null)).toBe('?');
  });

  it.each([
    ['process', { cmd: 'cmd /c x' }, 'cmd /c x'],
    ['process', { cmd: null }, 'C:\\Users\\a\\x.exe'],
    ['injection', { type: 'tamper', info: 'Image is replaced' }, /: Image is replaced$/],
    ['injection', { type: 'tamper', info: null }, /\S/],
    [
      'injection',
      { type: 'thread', targetImage: 'notepad.exe', targetPid: 7 },
      /notepad\.exe \(PID 7\)/,
    ],
    [
      'injection',
      { type: 'access', targetImage: null, targetPid: null, access: '0x1010' },
      /\? · 0x1010$/,
    ],
    ['network', { protocol: 'tcp', host: null, ip: '1.2.3.4', port: 443 }, 'tcp 1.2.3.4:443'],
    ['network', { protocol: null, host: null, ip: null, port: null }, '?'],
    ['dns', { query: 'a.example', results: '1.2.3.4;' }, 'a.example → 1.2.3.4'],
    ['dns', { query: 'a.example', results: null }, 'a.example'],
    ['file', { path: 'C:\\a' }, 'C:\\a'],
    ['deleted', { path: null }, ''],
    ['module', { path: 'C:\\ok.dll', signed: 1 }, 'C:\\ok.dll'],
    ['module', { path: 'C:\\mau.dll', signed: 0 }, /^C:\\mau\.dll · \S/],
    ['pipe', { path: '\\x', action: 'create' }, 'criou \\x'],
    ['pipe', { path: '\\x', action: 'connect' }, 'conectou a \\x'],
    [
      'registry',
      { action: 'SetValue', key: 'HKU\\Run', details: 'x.exe' },
      'SetValue HKU\\Run = x.exe',
    ],
    ['registry', { action: null, key: null, details: null }, ''],
  ] as [TimelineKind, SandboxTimelineEvent['detail'], string | RegExp][])(
    '%s: %o',
    (kind, detail, text) => {
      if (typeof text === 'string') expect(describe(ev(kind, detail))).toBe(text);
      else expect(describe(ev(kind, detail))).toMatch(text);
    },
  );
});

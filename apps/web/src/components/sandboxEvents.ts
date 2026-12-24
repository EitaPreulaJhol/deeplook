import type { SandboxTimelineEvent } from '../api/types';
import { t } from '../i18n/sandbox';

export const KIND_LABEL = {
  process: 'kindProcess',
  injection: 'kindInjection',
  network: 'kindNetwork',
  dns: 'kindDns',
  file: 'kindFile',
  registry: 'kindRegistry',
  deleted: 'kindDeleted',
  module: 'kindModule',
  pipe: 'kindPipe',
} as const;
export const LINKED_LABEL = {
  injection: 'linkedInjection',
  dropped: 'linkedDropped',
  command: 'linkedCommand',
  wmi: 'linkedWmi',
  msi: 'linkedMsi',
} as const;

/** O nome do executavel, sem a pasta. */
export const base = (path: string | null) => (path ? (path.split(/[\\/]/).pop() ?? path) : '?');

/** O que aconteceu, numa linha de texto (vem de arquivo hostil: so texto, nunca HTML). */
export function describe(e: SandboxTimelineEvent): string {
  const d = e.detail;
  switch (e.kind) {
    case 'process':
      return String(d.cmd ?? e.image ?? '');
    case 'injection': {
      if (d.type === 'tamper') return `${t('injTamper')}${d.info ? `: ${d.info}` : ''}`;
      const pid = d.targetPid !== null ? ` (PID ${d.targetPid})` : '';
      const target = `${d.targetImage ?? '?'}${pid}`;
      return d.type === 'thread'
        ? t('injThread', { target })
        : `${t('injAccess', { target })}${d.access ? ` · ${d.access}` : ''}`;
    }
    case 'network':
      return `${d.protocol ?? ''} ${d.host ?? d.ip ?? '?'}${d.port !== null ? `:${d.port}` : ''}`.trim();
    case 'dns':
      return d.results ? `${d.query} → ${String(d.results).replace(/;$/, '')}` : String(d.query);
    case 'file':
    case 'deleted':
      return String(d.path ?? '');
    case 'module': {
      const path = String(d.path ?? '');
      return d.signed ? path : `${path} · ${t('moduleUnsigned')}`;
    }
    case 'pipe':
      return `${d.action === 'connect' ? t('pipeConnect') : t('pipeCreate')} ${d.path ?? ''}`;
    case 'registry':
      return `${d.action ?? ''} ${d.key ?? ''}${d.details ? ` = ${d.details}` : ''}`.trim();
  }
}

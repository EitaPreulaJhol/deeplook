import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { api } from '../api/client';
import type { SandboxApiArg, SandboxApiCalls as Data, SandboxApiCategory } from '../api/types';
import { intlLocale } from '../i18n';
import { t } from '../i18n/sandbox';

const LABEL = {
  crypto: 'apiCrypto',
  network: 'apiNetwork',
  input: 'apiInput',
  environment: 'apiEnvironment',
  memory: 'apiMemory',
  execution: 'apiExecution',
  file: 'apiFile',
  registry: 'apiRegistry',
  mutex: 'apiMutex',
  system: 'apiSystem',
  device: 'apiDevice',
} as const satisfies Record<SandboxApiCategory, string>;
const CATEGORIES = Object.keys(LABEL) as SandboxApiCategory[];

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString(intlLocale());
const base = (path: string | null) => (path ? (path.split(/[\\/]/).pop() ?? path) : '?');

/** Um argumento em texto. Vem do programa analisado: nunca HTML. */
function show(a: SandboxApiArg): string {
  if (a === null) return '—';
  if (typeof a !== 'object') return String(a);
  if (a.text !== undefined) return `"${a.text}" (${a.size} bytes)`;
  return a.hex ? `${a.hex.replace(/../g, '$& ').trim()} (${a.size} bytes)` : `${a.size} bytes`;
}

/**
 * As chamadas de API da amostra (apps/api/src/lib/api-monitor.ts): o que ela cifrou, leu, consultou
 * e procurou, com o marcador do que partiu de codigo em memoria. So existe com o monitor pedido.
 */
export function SandboxApiCalls({
  sessionId,
  running,
  intervalS,
}: {
  sessionId: string;
  running: boolean;
  intervalS: number;
}) {
  const [category, setCategory] = useState<SandboxApiCategory | 'fromMemory' | null>(null);
  const [page, setPage] = useState(1);
  const params = new URLSearchParams({ page: String(page) });
  if (category === 'fromMemory') params.set('memory', 'true');
  else if (category) params.set('categories', category);
  const { data } = useQuery({
    queryKey: ['sandbox', 'api-calls', sessionId, category, page],
    queryFn: () => api.get<Data>(`/sandbox/${sessionId}/api-calls?${params}`),
    placeholderData: keepPreviousData,
    refetchInterval: running && intervalS ? intervalS * 1000 : false,
  });
  if (!data?.enabled) return null;
  const all = Object.values(data.counts).reduce((a, b) => a + b, 0);
  const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
  const pick = (c: typeof category) => {
    setCategory(c);
    setPage(1);
  };
  const filter = (c: typeof category, label: string, n: number) => (
    <button
      key={c ?? 'all'}
      type="button"
      className="dl-btn"
      aria-pressed={category === c}
      onClick={() => pick(c)}
    >
      {label} ({n})
    </button>
  );
  return (
    <details className="dl-static-strings dl-traffic dl-api-calls" open>
      <summary>
        {t('apiTitle')} ({all})
      </summary>
      <p className="dl-hint-muted">{t('apiHelp')}</p>
      {all === 0 ? (
        <p className="dl-hint-muted">{t('apiNone')}</p>
      ) : (
        <>
          {data.mutexes.length > 0 && (
            <p>
              <strong>{t('apiMutex')}:</strong>{' '}
              <span className="dl-mono dl-break">{data.mutexes.join(' · ')}</span>
            </p>
          )}
          <div className="dl-traffic__kinds" role="group" aria-label={t('trafFilter')}>
            {filter(null, t('trafAll'), all)}
            {data.fromMemory > 0 && filter('fromMemory', t('apiFromMemory'), data.fromMemory)}
            {CATEGORIES.filter((c) => data.counts[c]).map((c) =>
              filter(c, t(LABEL[c]), data.counts[c]!),
            )}
          </div>
          <table className="dl-risk__reasons" aria-label={t('apiTitle')}>
            <thead>
              <tr>
                <th scope="col">{t('clicksTime')}</th>
                <th scope="col">{t('process')}</th>
                <th scope="col">{t('apiFunction')}</th>
                <th scope="col">{t('apiArgs')}</th>
                <th scope="col">{t('idsCount')}</th>
              </tr>
            </thead>
            <tbody>
              {data.calls.map((c) => (
                <tr key={c.id}>
                  <td>{fmtTime(c.time)}</td>
                  <td title={c.image ?? undefined}>
                    {base(c.image)} <span className="dl-hint-muted">PID {c.pid}</span>
                  </td>
                  <td className="dl-mono">
                    {c.api}
                    {c.fromMemory && (
                      <span className="dl-timeline__tag" title={t('apiFromMemoryHelp')}>
                        {t('apiFromMemory')}
                      </span>
                    )}
                  </td>
                  <td className="dl-mono dl-break">{c.args.map(show).join(', ')}</td>
                  <td>{c.count.toLocaleString(intlLocale())}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {pages > 1 && (
            <p className="dl-traffic__pages">
              <button
                type="button"
                className="dl-btn"
                disabled={page <= 1}
                onClick={() => setPage(page - 1)}
              >
                {t('trafPrev')}
              </button>
              <span>{t('trafPage', { page, pages })}</span>
              <button
                type="button"
                className="dl-btn"
                disabled={page >= pages}
                onClick={() => setPage(page + 1)}
              >
                {t('trafNext')}
              </button>
            </p>
          )}
        </>
      )}
    </details>
  );
}

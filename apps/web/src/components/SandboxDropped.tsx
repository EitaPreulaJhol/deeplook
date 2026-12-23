import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';

import { api } from '../api/client';
import type { SandboxDropped as Data } from '../api/types';
import { intlLocale } from '../i18n';
import { t } from '../i18n/sandbox';
import { HpsmMessage } from './messages';

const base = (path: string | null) => (path ? (path.split(/[\\/]/).pop() ?? path) : '—');

/**
 * Os arquivos que a amostra gravou na VM, recuperados como amostras filhas
 * (apps/api/src/lib/sandbox-dropped.ts). Com o ambiente no ar, o analista pede a recuperacao.
 */
export function SandboxDropped({ sessionId, running }: { sessionId: string; running: boolean }) {
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = ['sandbox', 'dropped', sessionId];
  const { data } = useQuery({
    queryKey: key,
    queryFn: () => api.get<Data>(`/sandbox/${sessionId}/dropped`),
    refetchInterval: (q) =>
      running && (q.state.data?.busy || q.state.data?.scheduledAt) ? 5000 : false,
  });
  if (!data?.enabled || (!data.files.length && !running)) return null;
  const busy = asking || data.busy;
  const recover = async () => {
    setAsking(true);
    setError(null);
    try {
      await api.post(`/sandbox/${sessionId}/dropped`);
      await queryClient.invalidateQueries({ queryKey: key });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAsking(false);
    }
  };
  return (
    <details className="dl-static-strings dl-dropped" open>
      <summary>
        {t('dropTitle')}
        {data.files.length > 0 && ` (${data.files.length})`}
      </summary>
      <p className="dl-hint-muted">
        {t('dropHelp')}
        {running &&
          data.scheduledAt &&
          ` ${t('dropScheduled', {
            time: new Date(data.scheduledAt).toLocaleTimeString(intlLocale()),
          })}`}
      </p>
      {running && (
        <button type="button" className="dl-btn" disabled={busy} onClick={() => void recover()}>
          {busy ? t('dropRecovering') : t('dropRecover')}
        </button>
      )}
      {error && <HpsmMessage kind="error">{error}</HpsmMessage>}
      {data.files.length === 0 ? (
        <p className="dl-hint-muted">{t('dropNone')}</p>
      ) : (
        <table className="dl-risk__reasons" aria-label={t('dropTitle')}>
          <thead>
            <tr>
              <th scope="col">{t('dropPath')}</th>
              <th scope="col">{t('process')}</th>
              <th scope="col">{t('memSize')}</th>
              <th scope="col">SHA-256</th>
              <th scope="col">{t('dropResult')}</th>
            </tr>
          </thead>
          <tbody>
            {data.files.map((f) => (
              <tr key={f.id}>
                <td className="dl-mono dl-break">{f.path}</td>
                <td title={f.image ?? undefined}>{base(f.image)}</td>
                <td>{f.size?.toLocaleString(intlLocale()) ?? '—'}</td>
                <td className="dl-mono dl-break">{f.sha256 ?? '—'}</td>
                <td>
                  {f.childEntryId ? (
                    <Link to={`/entries/${f.childEntryId}`}>{t('dropOpen')}</Link>
                  ) : (
                    f.error
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </details>
  );
}

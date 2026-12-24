import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';

import { api } from '../api/client';
import type { SandboxRanScript, SandboxScripts as Data } from '../api/types';
import { intlLocale } from '../i18n';
import { t } from '../i18n/sandbox';
import { HpsmMessage } from './messages';
import { StatusText, type StatusTone } from './tags';

const RISK = {
  high: { key: 'scriptRiskHigh', tone: 'red' },
  medium: { key: 'scriptRiskMedium', tone: 'orange' },
  low: { key: 'scriptRiskLow', tone: 'gray' },
} as const satisfies Record<string, { key: string; tone: StatusTone }>;

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString(intlLocale());
const base = (path: string | null) => (path ? (path.split(/[\\/]/).pop() ?? path) : null);

function Script({ sessionId, script: s }: { sessionId: string; script: SandboxRanScript }) {
  const risk = s.analysis ? RISK[s.analysis.risk] : null;
  const first = s.text?.replace(/\s+/g, ' ').trim().slice(0, 160);
  return (
    <li className={s.sample ? 'is-sample' : undefined}>
      <details>
        <summary>
          <time dateTime={s.time}>{fmtTime(s.time)}</time>
          <span className="dl-traffic__kind">
            {s.source === 'amsi' ? `AMSI · ${s.app ?? '?'}` : 'PowerShell'}
          </span>
          <span>
            {base(s.image) ?? (s.pid === null ? '—' : `PID ${s.pid}`)}
            {s.sample && <span className="dl-timeline__tag">{t('timelineSampleTag')}</span>}
          </span>
          <code className="dl-mono dl-break">{first ?? t('scriptBinary', { n: s.size })}</code>
        </summary>
        <div className="dl-traffic__facts">
          <p>
            {risk && (
              <>
                <StatusText tone={risk.tone}>{t(risk.key)}</StatusText>{' '}
              </>
            )}
            {s.name && <span className="dl-mono dl-break">{s.name} · </span>}
            {s.size.toLocaleString(intlLocale())} bytes ·{' '}
            <span className="dl-mono dl-break">SHA-256 {s.sha256}</span>
            {s.truncated && ` · ${t('scriptTruncated')}`}
          </p>
          {s.childEntryId && (
            <p>
              <Link to={`/entries/${s.childEntryId}`}>{t('dropOpen')}</Link>
            </p>
          )}
          {(s.analysis?.findings.length ?? 0) > 0 && (
            <ul>
              {s.analysis!.findings.map((f) => (
                <li key={`${f.name}-${f.layer}`}>
                  <code className="dl-mono">{f.name}</code>: {f.why}
                </li>
              ))}
            </ul>
          )}
          {(s.analysis?.urls.length ?? 0) > 0 && (
            <p className="dl-mono dl-break">{s.analysis!.urls.join(' · ')}</p>
          )}
          {s.text && <pre className="dl-traffic__body">{s.text}</pre>}
          {s.text && (
            <p>
              {s.cut && `${t('scriptCut')} `}
              <a href={`/api/sandbox/${sessionId}/scripts/${s.id}`} download>
                {t('scriptDownload')}
              </a>
            </p>
          )}
        </div>
      </details>
    </li>
  );
}

/**
 * Os scripts como rodaram na VM (apps/api/src/lib/sandbox-scripts.ts): o PowerShell depois de
 * desfeita a ofuscacao de fora, as macros e scripts que passaram pelo AMSI e os assemblies .NET
 * carregados da memoria. Os da amostra de inicio; os do Windows, a pedido.
 */
export function SandboxScripts({
  sessionId,
  running,
  intervalS,
}: {
  sessionId: string;
  running: boolean;
  intervalS: number;
}) {
  const [all, setAll] = useState(false);
  const { data } = useQuery({
    queryKey: ['sandbox', 'scripts', sessionId],
    queryFn: () => api.get<Data>(`/sandbox/${sessionId}/scripts`),
    refetchInterval: running && intervalS ? intervalS * 1000 : false,
  });
  if (!data || (!data.enabled && !data.scripts.length)) return null;
  const own = data.scripts.filter((s) => s.sample);
  const others = data.scripts.length - own.length;
  const shown = all ? data.scripts : own;
  return (
    <details className="dl-static-strings dl-traffic dl-scripts" open>
      <summary>
        {t('scriptTitle')} ({own.length})
      </summary>
      <p className="dl-hint-muted">{t('scriptHelp')}</p>
      {data.error && (
        <HpsmMessage kind="warning">{t('scriptFailed', { error: data.error })}</HpsmMessage>
      )}
      {!own.length && <p className="dl-hint-muted">{t('scriptNone')}</p>}
      {others > 0 && (
        <p>
          <button type="button" className="dl-btn" aria-pressed={all} onClick={() => setAll(!all)}>
            {all ? t('scriptOnlySample') : t('scriptShowAll', { n: others })}
          </button>
        </p>
      )}
      {shown.length > 0 && (
        <ol className="dl-traffic__list">
          {shown.map((s) => (
            <Script key={s.id} sessionId={sessionId} script={s} />
          ))}
        </ol>
      )}
    </details>
  );
}

import { useQuery } from '@tanstack/react-query';

import { api } from '../api/client';
import type { SandboxBehavior as Data, SandboxBehaviorItem } from '../api/types';
import { intlLocale } from '../i18n';
import { behaviorLabel } from '../i18n/behavior';
import { t } from '../i18n/sandbox';
import { AttackTechniqueLinks, useAttack } from './attack';
import { HpsmLoading, HpsmMessage } from './messages';
import { StatusText } from './tags';

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString(intlLocale());
const base = (path: string | null) => (path ? (path.split(/[\\/]/).pop() ?? path) : '?');

const LEVEL = {
  high: { key: 'sigmaHigh', tone: 'red' },
  medium: { key: 'sigmaMedium', tone: 'orange' },
  low: { key: 'sigmaLow', tone: 'blue' },
} as const;

/** Um comportamento: a frase, e os eventos que o provam ao abrir. */
function BehaviorRow({ item }: { item: SandboxBehaviorItem }) {
  const level = LEVEL[item.level];
  return (
    <tr>
      <td>
        <StatusText tone={level.tone}>{t(level.key)}</StatusText>
      </td>
      <td>
        <details>
          <summary>
            {behaviorLabel(item.id)}{' '}
            <span className="dl-hint-muted">({t('behaviorEvidence', { n: item.count })})</span>
          </summary>
          <ul className="dl-behavior__evidence">
            {item.evidence.map((e, i) => (
              <li key={i}>
                <time dateTime={e.time}>{fmtTime(e.time)}</time>{' '}
                <span title={e.image ?? undefined}>
                  {base(e.image)}
                  {e.pid !== null && ` (${e.pid})`}
                </span>{' '}
                <code className="dl-break">{e.text}</code>
              </li>
            ))}
          </ul>
        </details>
      </td>
      <td>
        <AttackTechniqueLinks ids={item.techniques} />
      </td>
    </tr>
  );
}

/** As tecnicas por tatica, na ordem do ATT&CK (so as taticas com alguma tecnica). */
function AttackMatrix({ techniques }: { techniques: Data['attack'] }) {
  const { data } = useAttack(techniques.length > 0);
  if (!data || !techniques.length) return null;
  const names = new Map(data.techniques.map((x) => [x.id, x]));
  const columns = data.tactics
    .map((tactic) => ({
      ...tactic,
      items: techniques.filter((x) => names.get(x.id)?.tactics.includes(tactic.id)),
    }))
    .filter((c) => c.items.length);
  if (!columns.length) return null;
  return (
    <section aria-label={t('behaviorMatrix')}>
      <h5>{t('behaviorMatrix')}</h5>
      <p className="dl-hint-muted">{t('behaviorMatrixNote')}</p>
      <div className="dl-behavior__matrix">
        {columns.map((c) => (
          <div key={c.id}>
            <strong>{c.name}</strong>
            <ul>
              {c.items.map((x) => (
                <li key={x.id}>
                  <span className="dl-mono">{x.id}</span> {names.get(x.id)?.name}
                  <span className="dl-hint-muted">
                    {[...x.behaviors.map(behaviorLabel), ...x.sigma.map((s) => `Sigma: ${s}`)].join(
                      '; ',
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * O que a amostra fez, em frases (apps/api/src/lib/behavior.ts), com as provas e a matriz do
 * ATT&CK, que soma as tecnicas das regras Sigma. E a primeira coisa a ler numa execucao.
 */
export function SandboxBehavior({
  sessionId,
  running,
  intervalS,
}: {
  sessionId: string;
  running: boolean;
  intervalS: number;
}) {
  const { data, error } = useQuery({
    queryKey: ['sandbox', 'behavior', sessionId],
    queryFn: () => api.get<Data>(`/sandbox/${sessionId}/behavior`),
    refetchInterval: running && intervalS ? intervalS * 1000 : false,
  });
  return (
    <details className="dl-static-strings dl-behavior" open>
      <summary>
        {t('behaviorTitle')}
        {data && ` (${data.behaviors.length})`}
      </summary>
      {!data ? (
        error ? (
          <HpsmMessage kind="error">{error.message}</HpsmMessage>
        ) : (
          <HpsmLoading text={t('consultingEnv')} />
        )
      ) : (
        <>
          {data.behaviors.length === 0 ? (
            <p className="dl-hint-muted">
              {data.sample.found
                ? t('behaviorNone')
                : t('behaviorNoSample', { name: data.sample.name })}
            </p>
          ) : (
            <table className="dl-risk__reasons" aria-label={t('behaviorTitle')}>
              <thead>
                <tr>
                  <th scope="col">{t('sigmaLevel')}</th>
                  <th scope="col">{t('behaviorWhat')}</th>
                  <th scope="col">ATT&amp;CK</th>
                </tr>
              </thead>
              <tbody>
                {data.behaviors.map((b) => (
                  <BehaviorRow key={b.id} item={b} />
                ))}
              </tbody>
            </table>
          )}
          <AttackMatrix techniques={data.attack} />
        </>
      )}
    </details>
  );
}

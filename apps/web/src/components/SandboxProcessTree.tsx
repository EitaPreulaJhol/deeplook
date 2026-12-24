import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { api } from '../api/client';
import type {
  SandboxProcesses,
  SandboxProcessNode,
  SandboxTimeline as Timeline,
  TimelineKind,
} from '../api/types';
import { intlLocale } from '../i18n';
import { behaviorLabel } from '../i18n/behavior';
import { t } from '../i18n/sandbox';
import { HpsmLoading } from './messages';
import { base, describe, KIND_LABEL, LINKED_LABEL } from './sandboxEvents';
import { StatusText } from './tags';

const KINDS = Object.keys(KIND_LABEL).filter((k) => k !== 'process') as TimelineKind[];
const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString(intlLocale());

/** O pior nivel entre os comportamentos e as deteccoes Sigma do processo. */
function toneOf(p: SandboxProcessNode): 'red' | 'orange' | 'blue' | 'none' {
  const levels = [...p.behaviors, ...p.sigma].map((x) => x.level);
  if (levels.some((l) => l === 'high' || l === 'critical')) return 'red';
  if (levels.includes('medium')) return 'orange';
  return levels.length ? 'blue' : 'none';
}

/** Os eventos de um processo, por tipo. */
function ProcessEvents({ sessionId, process }: { sessionId: string; process: SandboxProcessNode }) {
  const present = KINDS.filter((k) => process.counts[k]);
  const [kind, setKind] = useState<TimelineKind | null>(null);
  const [page, setPage] = useState(1);
  const shown = kind ? [kind] : present;
  const params = new URLSearchParams({
    scope: 'all',
    process: process.guid,
    kinds: shown.join(','),
    page: String(page),
  });
  const { data } = useQuery({
    queryKey: ['sandbox', 'process', sessionId, process.guid, shown.join(), page],
    queryFn: () => api.get<Timeline>(`/sandbox/${sessionId}/timeline?${params}`),
    placeholderData: keepPreviousData,
    enabled: present.length > 0,
  });
  if (!present.length) return <p className="dl-hint-muted">{t('procNothing')}</p>;
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const pick = (k: TimelineKind | null) => {
    setKind(k);
    setPage(1);
  };
  return (
    <>
      <div className="dl-traffic__kinds" role="group" aria-label={t('procEvents')}>
        <button
          type="button"
          className="dl-btn"
          aria-pressed={kind === null}
          onClick={() => pick(null)}
        >
          {t('trafAll')}
        </button>
        {present.map((k) => (
          <button
            key={k}
            type="button"
            className="dl-btn"
            aria-pressed={kind === k}
            onClick={() => pick(k)}
          >
            {t(KIND_LABEL[k])} ({process.counts[k]})
          </button>
        ))}
      </div>
      {!data ? (
        <HpsmLoading text={t('consultingEnv')} />
      ) : (
        <ol className="dl-timeline__list dl-proctree__events">
          {data.events.map((e, i) => (
            <li key={i}>
              <time dateTime={e.time}>{fmtTime(e.time)}</time>
              <span className="dl-timeline__kind">{t(KIND_LABEL[e.kind])}</span>
              <code className="dl-mono dl-timeline__detail">{describe(e)}</code>
            </li>
          ))}
        </ol>
      )}
      {pages > 1 && (
        <div className="dl-timeline__pager">
          <button
            type="button"
            className="dl-btn"
            disabled={page <= 1}
            onClick={() => setPage(page - 1)}
          >
            {t('timelinePrev')}
          </button>
          <span>{t('timelinePage', { page, pages })}</span>
          <button
            type="button"
            className="dl-btn"
            disabled={page >= pages}
            onClick={() => setPage(page + 1)}
          >
            {t('timelineNext')}
          </button>
        </div>
      )}
    </>
  );
}

function ProcessDetails({
  sessionId,
  process: p,
}: {
  sessionId: string;
  process: SandboxProcessNode;
}) {
  const why =
    p.via === 'sample' || p.via === 'child'
      ? null
      : `${t(LINKED_LABEL[p.via])}${p.by ? ` (${t('linkedBy', { by: base(p.by) })})` : ''}`;
  const findings = [...p.behaviors.map((b) => behaviorLabel(b.id)), ...p.sigma.map((s) => s.title)];
  const fields: [string, string | null][] = [
    [t('procPath'), p.image],
    [t('procCmd'), p.cmd],
    [t('procUser'), p.user],
    [t('procIntegrity'), p.integrity],
    [t('procCwd'), p.cwd],
    ['SHA-256', p.sha256],
    [
      t('procVersion'),
      [p.description, p.company, p.version, p.originalName].filter(Boolean).join(' · ') || null,
    ],
    [
      t('procOpenedBy'),
      p.openedBy && `${p.openedBy.image}${p.openedBy.pid ? ` (${p.openedBy.pid})` : ''}`,
    ],
    [t('procWhy'), why],
    [t('procFindings'), findings.join(' · ') || null],
  ];
  return (
    <section className="dl-proctree__details" aria-label={`${base(p.image)} ${p.pid ?? ''}`}>
      <dl>
        {fields
          .filter(([, value]) => value)
          .map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd className="dl-break">{value}</dd>
            </div>
          ))}
      </dl>
      <ProcessEvents key={p.guid} sessionId={sessionId} process={p} />
    </section>
  );
}

function Branch({
  nodes,
  parent,
  all,
  selected,
  onSelect,
}: {
  nodes: SandboxProcessNode[];
  parent: string | null;
  all: SandboxProcessNode[];
  selected: string | null;
  onSelect: (guid: string | null) => void;
}) {
  if (!nodes.length) return null;
  return (
    <ul className={parent ? undefined : 'dl-proctree__root'}>
      {nodes.map((p) => {
        const tone = toneOf(p);
        const facts = [
          ...KINDS.filter((k) => p.counts[k]).map((k) => `${t(KIND_LABEL[k])} ${p.counts[k]}`),
          ...(p.apiCalls ? [`${t('treeApi')} ${p.apiCalls}`] : []),
        ];
        const findings = p.behaviors.length + p.sigma.length;
        return (
          <li key={p.guid}>
            <button
              type="button"
              className="dl-proctree__node"
              aria-expanded={selected === p.guid}
              onClick={() => onSelect(selected === p.guid ? null : p.guid)}
            >
              <span className="dl-proctree__name">
                {tone === 'none' ? (
                  base(p.image)
                ) : (
                  <StatusText tone={tone}>{base(p.image)}</StatusText>
                )}{' '}
                <span className="dl-hint-muted">PID {p.pid ?? '?'}</span>
                {p.via !== 'sample' && p.via !== 'child' && (
                  <span className="dl-timeline__tag">{t(LINKED_LABEL[p.via])}</span>
                )}
              </span>
              <code className="dl-mono dl-proctree__cmd">{p.cmd}</code>
              <span className="dl-hint-muted">
                {[
                  ...(findings ? [`${t('procFindings').toLowerCase()} ${findings}`] : []),
                  ...facts,
                ].join(' · ')}
              </span>
            </button>
            <Branch
              nodes={all.filter((x) => x.parent === p.guid)}
              parent={p.guid}
              all={all}
              selected={selected}
              onSelect={onSelect}
            />
          </li>
        );
      })}
    </ul>
  );
}

/**
 * A arvore de processos da amostra (apps/api/src/lib/process-tree.ts): quem abriu quem, a cor do
 * pior achado de cada um e, ao clicar, a ficha do processo com tudo o que ele fez.
 */
export function SandboxProcessTree({
  sessionId,
  running,
  intervalS,
}: {
  sessionId: string;
  running: boolean;
  intervalS: number;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const { data } = useQuery({
    queryKey: ['sandbox', 'processes', sessionId],
    queryFn: () => api.get<SandboxProcesses>(`/sandbox/${sessionId}/processes`),
    refetchInterval: running && intervalS ? intervalS * 1000 : false,
  });
  if (!data?.nodes.length) return null;
  const known = new Set(data.nodes.map((p) => p.guid));
  const process = data.nodes.find((p) => p.guid === selected);
  return (
    <details className="dl-static-strings dl-proctree" open>
      <summary>
        {t('treeTitle')} ({data.total})
      </summary>
      <p className="dl-hint-muted">
        {t('treeHelp')}
        {data.nodes.length < data.total &&
          ` ${t('treeCut', { n: data.nodes.length, total: data.total })}`}
      </p>
      <div className="dl-proctree__scroll">
        <Branch
          nodes={data.nodes.filter((p) => !p.parent || !known.has(p.parent))}
          parent={null}
          all={data.nodes}
          selected={selected}
          onSelect={setSelected}
        />
      </div>
      {process && <ProcessDetails sessionId={sessionId} process={process} />}
    </details>
  );
}

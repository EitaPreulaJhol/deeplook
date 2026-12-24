import { Checkbox } from '@carbon/react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Fragment, type ReactNode, useId, useState } from 'react';
import { Link } from 'react-router-dom';

import { api } from '../api/client';
import type {
  SandboxLinkedProcess,
  SandboxTimeline as Timeline,
  SandboxTimelineEvent,
  SandboxTimelineMarker,
  TimelineKind,
} from '../api/types';
import { intlLocale } from '../i18n';
import { t } from '../i18n/sandbox';
import { HpsmLoading } from './messages';

const KINDS: TimelineKind[] = ['process', 'injection', 'network', 'dns', 'file', 'registry'];
const KIND_LABEL = {
  process: 'kindProcess',
  injection: 'kindInjection',
  network: 'kindNetwork',
  dns: 'kindDns',
  file: 'kindFile',
  registry: 'kindRegistry',
} as const;
const MARKER_LABEL = {
  started: 'markerStarted',
  autorun: 'markerAutorun',
  sample: 'markerSample',
  screenshot: 'markerScreenshot',
  reboot: 'markerReboot',
  stopped: 'markerStopped',
} as const;

const LINKED_LABEL = {
  injection: 'linkedInjection',
  dropped: 'linkedDropped',
  command: 'linkedCommand',
  wmi: 'linkedWmi',
  msi: 'linkedMsi',
} as const;

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString(intlLocale());
/** O nome do executavel, sem a pasta. */
const base = (path: string | null) => (path ? (path.split(/[\\/]/).pop() ?? path) : '?');

/** O que aconteceu, numa linha de texto (vem de arquivo hostil: so texto, nunca HTML). */
function describe(e: SandboxTimelineEvent): string {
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
      return String(d.path ?? '');
    case 'registry':
      return `${d.action ?? ''} ${d.key ?? ''}${d.details ? ` = ${d.details}` : ''}`.trim();
  }
}

function MarkerRow({ marker, sessionId }: { marker: SandboxTimelineMarker; sessionId: string }) {
  const label = t(MARKER_LABEL[marker.kind]);
  if (marker.kind === 'screenshot' && marker.id) {
    // A propria imagem, para ver na tela o que os eventos em volta fizeram; o clique abre inteira.
    const src = `/api/sandbox/${sessionId}/artifacts/${marker.id}`;
    return (
      <li className="dl-timeline__marker dl-timeline__marker--shot">
        <time dateTime={marker.time}>{fmtTime(marker.time)}</time>
        <a className="dl-timeline__shot" href={src} target="_blank" rel="noreferrer">
          <img
            src={src}
            alt={t('vmScreenAt', { time: fmtTime(marker.time) })}
            loading="lazy"
            decoding="async"
          />
          <span>{label}</span>
        </a>
      </li>
    );
  }
  return (
    <li className="dl-timeline__marker">
      <time dateTime={marker.time}>{fmtTime(marker.time)}</time>
      <span>{label}</span>
    </li>
  );
}

/** O que buscar nas outras execucoes a partir de um evento (plans/caca-e-formatos, item 2). */
function huntOf(e: SandboxTimelineEvent): { field: string; value: string } | null {
  const d = e.detail;
  const pick = (field: string, value: unknown) =>
    typeof value === 'string' && value.trim().length >= 2 ? { field, value } : null;
  switch (e.kind) {
    case 'process':
      return pick('process', e.image ? base(e.image) : null);
    case 'injection':
      return pick('process', d.targetImage);
    case 'network':
      return pick('network', d.host ?? d.ip);
    case 'dns':
      return pick('dns', d.query);
    case 'file':
      return pick('file', d.path);
    case 'registry':
      return pick('registry', d.key);
  }
}

/** Os processos que nao descendem da amostra mas contam como dela, com o motivo de cada um. */
function LinkedProcesses({ items }: { items: SandboxLinkedProcess[] }) {
  if (!items.length) return null;
  return (
    <div className="dl-timeline__linked">
      <strong>{t('linkedTitle', { n: items.length })}</strong>
      <ul>
        {items.map((p, i) => (
          <li key={i}>
            <time dateTime={p.time}>{fmtTime(p.time)}</time>{' '}
            <span className="dl-mono" title={p.image ?? undefined}>
              {base(p.image)}
            </span>
            {p.pid !== null && <span className="dl-hint-muted"> PID {p.pid}</span>}
            {': '}
            {t(LINKED_LABEL[p.via])}
            {p.by && <span className="dl-hint-muted"> ({t('linkedBy', { by: base(p.by) })})</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function EventRow({ event, showSample }: { event: SandboxTimelineEvent; showSample: boolean }) {
  const hunt = huntOf(event);
  return (
    <li className={`dl-timeline__event${showSample && event.sample ? ' is-sample' : ''}`}>
      <time dateTime={event.time}>{fmtTime(event.time)}</time>
      <span className={`dl-timeline__kind dl-timeline__kind--${event.kind}`}>
        {t(KIND_LABEL[event.kind])}
      </span>
      <span className="dl-timeline__proc">
        {base(event.image)}
        {event.pid !== null && <span className="dl-hint-muted"> PID {event.pid}</span>}
        {showSample && event.sample && (
          <span className="dl-timeline__tag">{t('timelineSampleTag')}</span>
        )}
      </span>
      <code className="dl-mono dl-timeline__detail">{describe(event)}</code>
      {hunt && (
        <Link
          className="dl-timeline__hunt"
          to={`/busca-sandbox?${new URLSearchParams({ ...hunt, op: hunt.field === 'process' ? 'ends' : 'contains' })}`}
          title={t('huntElsewhere')}
        >
          {t('huntElsewhere')}
        </Link>
      )}
    </li>
  );
}

/**
 * As marcas do ambiente (no ar, amostra aberta, prints, fim) entre os eventos da pagina: as de
 * depois do primeiro evento dela (na primeira, tambem as de antes) e de antes do primeiro evento da
 * proxima (na ultima, tambem as de depois). Assim a marca no intervalo entre duas paginas nao some.
 */
function merge(
  events: SandboxTimelineEvent[],
  markers: SandboxTimelineMarker[],
  first: boolean,
  next: string | null,
): (
  { kind: 'event'; event: SandboxTimelineEvent } | { kind: 'marker'; marker: SandboxTimelineMarker }
)[] {
  const start = events[0]?.time;
  const inPage = markers.filter(
    (m) => (first || start === undefined || m.time >= start) && (next === null || m.time < next),
  );
  const items: ReturnType<typeof merge> = events.map((event) => ({ kind: 'event', event }));
  for (const marker of inPage) {
    const at = items.findIndex((i) => i.kind === 'event' && i.event.time > marker.time);
    items.splice(at === -1 ? items.length : at, 0, { kind: 'marker', marker });
  }
  return items;
}

function TimelineBody({ sessionId, running }: { sessionId: string; running: boolean }) {
  const id = useId();
  const [scope, setScope] = useState<'sample' | 'all' | null>(null);
  const [kinds, setKinds] = useState<TimelineKind[]>(KINDS);
  const [page, setPage] = useState(1);
  const params = new URLSearchParams({ page: String(page) });
  if (scope) params.set('scope', scope);
  if (kinds.length < KINDS.length) params.set('kinds', kinds.join(','));
  const query = useQuery({
    queryKey: ['sandbox', 'timeline', sessionId, scope, kinds.join(), page],
    queryFn: () => api.get<Timeline>(`/sandbox/${sessionId}/timeline?${params}`),
    placeholderData: keepPreviousData,
    refetchInterval: running ? 60_000 : false,
  });
  const data = query.data;
  if (!data) return <HpsmLoading text={t('consultingEnv')} />;
  const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
  const toggleKind = (kind: TimelineKind, on: boolean) => {
    const next = on
      ? KINDS.filter((k) => k === kind || kinds.includes(k))
      : kinds.filter((k) => k !== kind);
    if (!next.length) return;
    setKinds(next);
    setPage(1);
  };
  // A exportacao leva os filtros da tela, sem a paginacao (plans/ajustes-usabilidade, item 6).
  const exportParams = new URLSearchParams({ scope: data.scope });
  if (kinds.length < KINDS.length) exportParams.set('kinds', kinds.join(','));
  const exportUrl = (format: 'csv' | 'json') =>
    `/api/sandbox/${sessionId}/timeline/export?${exportParams}&format=${format}`;
  let note: ReactNode = null;
  if (!data.sample.found)
    note = <p className="dl-hint-muted">{t('timelineNoSample', { name: data.sample.name })}</p>;
  return (
    <div className="dl-timeline__body">
      <div className="dl-timeline__filters">
        <fieldset className="dl-timeline__scope">
          <legend>{t('timelineShow')}</legend>
          {(['sample', 'all'] as const).map((s) => (
            <label key={s}>
              <input
                type="radio"
                name={`${id}-scope`}
                checked={(scope ?? data.scope) === s}
                disabled={s === 'sample' && !data.sample.found}
                onChange={() => {
                  setScope(s);
                  setPage(1);
                }}
              />{' '}
              {t(s === 'sample' ? 'timelineSample' : 'timelineAll')}
            </label>
          ))}
        </fieldset>
        <fieldset className="dl-timeline__kinds">
          <legend>{t('timelineKinds')}</legend>
          {KINDS.map((kind) => (
            <Checkbox
              key={kind}
              id={`${id}-${kind}`}
              labelText={t(KIND_LABEL[kind])}
              checked={kinds.includes(kind)}
              onChange={(_, { checked }) => toggleKind(kind, checked)}
            />
          ))}
        </fieldset>
      </div>
      {note}
      <LinkedProcesses items={data.sample.linked ?? []} />
      <div className="dl-timeline__head">
        <p className="dl-timeline__total" aria-live="polite">
          {t('timelineTotal', { n: data.total })}
        </p>
        {data.total > 0 && (
          <>
            {/* Anexo (Content-Disposition): baixa sem sair da pagina. */}
            <a className="dl-btn" href={exportUrl('csv')}>
              {t('exportCsv')}
            </a>
            <a className="dl-btn" href={exportUrl('json')}>
              {t('exportJson')}
            </a>
          </>
        )}
      </div>
      {data.events.length === 0 && <p className="dl-hint-muted">{t('timelineEmpty')}</p>}
      {/* Sem evento no filtro, as marcas (e as prints) continuam: o que a tela mostrou. */}
      {(data.events.length > 0 || data.markers.length > 0) && (
        <ol className="dl-timeline__list">
          {merge(data.events, data.markers, page === 1, data.next ?? null).map((item, i) => (
            <Fragment key={i}>
              {item.kind === 'event' ? (
                <EventRow event={item.event} showSample={data.scope === 'all'} />
              ) : (
                <MarkerRow marker={item.marker} sessionId={sessionId} />
              )}
            </Fragment>
          ))}
        </ol>
      )}
      {pages > 1 && (
        <div className="dl-timeline__pager">
          <button
            type="button"
            className="dl-btn"
            disabled={page <= 1}
            onClick={() => setPage((p) => p - 1)}
          >
            {t('timelinePrev')}
          </button>
          <span>{t('timelinePage', { page, pages })}</span>
          <button
            type="button"
            className="dl-btn"
            disabled={page >= pages}
            onClick={() => setPage((p) => p + 1)}
          >
            {t('timelineNext')}
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Linha do tempo de uma execucao (plans/sandbox-execucoes, fase 3): processos, rede, DNS, arquivos
 * e registro numa sequencia so, com as marcas do ambiente. Por padrao, so a amostra e o que ela
 * abriu (pela arvore de processos do Sysmon). Carrega ao abrir o bloco.
 */
export function SandboxTimeline({ sessionId, running }: { sessionId: string; running: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="dl-static-strings dl-timeline"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>{t('timelineTitle')}</summary>
      {open && <TimelineBody sessionId={sessionId} running={running} />}
    </details>
  );
}

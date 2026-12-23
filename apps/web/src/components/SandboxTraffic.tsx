import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';

import { api } from '../api/client';
import type {
  SandboxNetworkBody,
  SandboxNetworkEvent,
  SandboxNetworkKind,
  SandboxTraffic as Traffic,
} from '../api/types';
import { intlLocale } from '../i18n';
import { t } from '../i18n/sandbox';
import { HpsmMessage } from './messages';
import { NETWORK_MODE_LABEL } from './sandboxNetworkMode';

const KIND_LABEL = {
  http: 'trafHttp',
  dns: 'trafDns',
  tls: 'trafTls',
  mail: 'trafMail',
  ftp: 'trafFtp',
  raw: 'trafRaw',
  ping: 'trafPing',
  blocked: 'trafBlocked',
  limit: 'trafLimit',
} as const satisfies Record<SandboxNetworkKind, string>;
const KINDS = Object.keys(KIND_LABEL) as SandboxNetworkKind[];

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString(intlLocale());
const fmtBytes = (n: number) => `${n.toLocaleString(intlLocale())} bytes`;
const peer = (e: SandboxNetworkEvent) =>
  `${e.host ?? e.dst ?? '?'}${e.dstPort ? `:${e.dstPort}` : ''}`;

/** A conversa numa linha. Vem de arquivo hostil: so texto, nunca link nem HTML. */
function describe(e: SandboxNetworkEvent): string {
  switch (e.kind) {
    case 'http':
      return `${e.method ?? '?'} ${e.url ?? peer(e)}${e.status ? ` → ${e.status}` : ''}`;
    case 'dns':
      return `${e.host ?? '?'} (${e.qtype ?? '?'}) → ${e.answers?.join(', ') || (e.error ?? '—')}`;
    case 'mail':
      return `${peer(e)} · ${e.from ?? e.user ?? '?'} → ${e.to?.join(', ') || '—'}`;
    case 'ftp':
      return `${peer(e)} · ${e.method ?? ''} ${e.path ?? e.user ?? ''}`;
    case 'raw':
      return `${peer(e)} · ${t('trafRawSizes', { sent: e.request?.size ?? 0, received: e.response?.size ?? 0 })}`;
    case 'limit':
      return e.error ?? '';
    default:
      return `${peer(e)}${e.error ? ` · ${e.error}` : ''}`;
  }
}

/** "4d5a90..." em grupos de um byte. */
const spaced = (hex: string) => hex.match(/../g)?.join(' ') ?? '';

function BodyView({ label, body }: { label: string; body: SandboxNetworkBody | undefined }) {
  if (!body) return null;
  return (
    <>
      <dt>{label}</dt>
      <dd>
        {fmtBytes(body.size)}
        {body.sha256 && <span className="dl-mono dl-break"> · SHA-256 {body.sha256}</span>}
        {(body.text || body.hex) && (
          <pre className="dl-traffic__body">{body.text ?? spaced(body.hex!)}</pre>
        )}
      </dd>
    </>
  );
}

function Details({ event: e }: { event: SandboxNetworkEvent }) {
  const facts: [string, ReactNode][] = [];
  if (e.dst) facts.push([t('sysmonDestination'), `${e.dst}${e.dstPort ? `:${e.dstPort}` : ''}`]);
  if (e.user) facts.push([t('trafUser'), e.user]);
  if (e.password) facts.push([t('trafPassword'), e.password]);
  if (e.version) facts.push(['TLS', [e.version, e.alpn].filter(Boolean).join(' · ')]);
  if (e.cert) {
    facts.push([
      t('trafCert'),
      `${e.cert.subject} · ${t('trafIssuer', { issuer: e.cert.issuer })}${e.cert.problem ? ` · ${e.cert.problem}` : ''}`,
    ]);
  }
  if (e.headers && Object.keys(e.headers).length) {
    facts.push([
      t('trafHeaders'),
      <pre key="h" className="dl-traffic__body">
        {Object.entries(e.headers)
          .map(([k, v]) => `${k}: ${v}`)
          .join('\n')}
      </pre>,
    ]);
  }
  if (e.error && e.kind !== 'limit') facts.push([t('trafNote'), e.error]);
  return (
    <dl className="dl-traffic__facts">
      {facts.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className="dl-break">{value}</dd>
        </div>
      ))}
      <div>
        <BodyView label={t('trafSent')} body={e.request} />
      </div>
      <div>
        <BodyView label={t('trafReceived')} body={e.response} />
      </div>
    </dl>
  );
}

/**
 * As conversas de rede da VM, com o TLS aberto (apps/api/src/lib/network-events.ts): o que ela
 * pediu, para quem, e o que mandou. So nos modos "internet simulada" e "internet real"; no isolado,
 * nada aparece aqui.
 */
export function SandboxTraffic({ sessionId, running }: { sessionId: string; running: boolean }) {
  const [kind, setKind] = useState<SandboxNetworkKind | null>(null);
  const [page, setPage] = useState(1);
  const params = new URLSearchParams({ page: String(page) });
  if (kind) params.set('kinds', kind);
  const { data } = useQuery({
    queryKey: ['sandbox', 'traffic', sessionId, kind, page],
    queryFn: () => api.get<Traffic>(`/sandbox/${sessionId}/network?${params}`),
    placeholderData: keepPreviousData,
    refetchInterval: running ? 10_000 : false,
  });
  if (!data || data.mode === 'isolated') return null;
  const total = Object.values(data.counts).reduce((a, b) => a + b, 0);
  const shown = kind ? (data.counts[kind] ?? 0) : total;
  const pages = Math.max(1, Math.ceil(shown / data.pageSize));
  const pick = (k: SandboxNetworkKind | null) => {
    setKind(k);
    setPage(1);
  };
  return (
    <details className="dl-static-strings dl-traffic" open>
      <summary>
        {t('trafTitle')} ({total})
      </summary>
      <p className="dl-hint-muted">
        <strong>{t(NETWORK_MODE_LABEL[data.mode])}</strong>{' '}
        {t(data.mode === 'fake' ? 'netModeFakeHelp' : 'netModeInternetHelp')}
      </p>
      {data.tlsInspect && data.ca.error && (
        <HpsmMessage kind="warning">{t('trafCaFailed', { error: data.ca.error })}</HpsmMessage>
      )}
      {data.keys && (
        <p>
          <a href={`/api/sandbox/${sessionId}/network/keys`} download>
            {t('trafKeys')}
          </a>{' '}
          <span className="dl-hint-muted">{t('trafKeysHelp')}</span>
        </p>
      )}
      {total === 0 ? (
        <p className="dl-hint-muted">{t('trafNone')}</p>
      ) : (
        <>
          <div className="dl-traffic__kinds" role="group" aria-label={t('trafFilter')}>
            <button
              type="button"
              className="dl-btn"
              aria-pressed={!kind}
              onClick={() => pick(null)}
            >
              {t('trafAll')} ({total})
            </button>
            {KINDS.filter((k) => data.counts[k]).map((k) => (
              <button
                key={k}
                type="button"
                className="dl-btn"
                aria-pressed={kind === k}
                onClick={() => pick(k)}
              >
                {t(KIND_LABEL[k])} ({data.counts[k]})
              </button>
            ))}
          </div>
          <ol className="dl-traffic__list">
            {data.events.map((e) => (
              <li key={e.seq} className={e.by.some((o) => o.sample) ? 'is-sample' : undefined}>
                <details>
                  <summary>
                    <time dateTime={e.time}>{fmtTime(e.time)}</time>
                    <span className="dl-traffic__kind">
                      {t(KIND_LABEL[e.kind])}
                      {e.tls && e.kind !== 'tls' && ' · TLS'}
                    </span>
                    <span>
                      {e.by.map((o) => o.image).join(', ') || '—'}
                      {e.by.some((o) => o.sample) && (
                        <span className="dl-timeline__tag">{t('timelineSampleTag')}</span>
                      )}
                    </span>
                    <code className="dl-mono dl-break">{describe(e)}</code>
                  </summary>
                  <Details event={e} />
                </details>
              </li>
            ))}
          </ol>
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

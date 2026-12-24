import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import { api } from '../api/client';
import { intlLocale } from '../i18n';
import { t } from '../i18n/sandbox';

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString(intlLocale());
/** Uma tela parada por minutos nao precisa esperar minutos: cada quadro fica no maximo isto. */
const LONGEST_MS = 1500;
const SPEED = 4;
const NONE: { time: string }[] = [];

/**
 * A gravacao da tela de um ambiente encerrado: um quadro por mudanca, com a hora de cada um. Os
 * trechos parados passam depressa.
 */
export function SandboxRecording({ sessionId }: { sessionId: string }) {
  const { data } = useQuery({
    queryKey: ['sandbox', 'recording', sessionId],
    queryFn: () => api.get<{ frames: { time: string }[] }>(`/sandbox/${sessionId}/recording`),
    staleTime: Infinity,
  });
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const frames = data?.frames ?? NONE;
  const last = frames.length - 1;
  const src = (i: number) => `/api/sandbox/${sessionId}/recording/${i}`;

  useEffect(() => {
    if (!playing || index >= last) return;
    const gap = Date.parse(frames[index + 1].time) - Date.parse(frames[index].time);
    // O proximo ja carregado, para nao piscar.
    const next = new Image();
    next.src = `/api/sandbox/${sessionId}/recording/${index + 1}`;
    const timer = setTimeout(() => setIndex(index + 1), Math.min(LONGEST_MS, gap / SPEED));
    return () => clearTimeout(timer);
  }, [playing, index, last, frames, sessionId]);

  if (!frames.length) return null;
  const shown = Math.min(index, last);
  const active = playing && shown < last;
  return (
    <details className="dl-static-strings dl-recording">
      <summary>
        {t('recTitle')} ({fmtTime(frames[0].time)} – {fmtTime(frames[last].time)})
      </summary>
      <img
        src={src(shown)}
        alt={t('recFrame', { time: fmtTime(frames[shown].time) })}
        loading="lazy"
      />
      <div className="dl-recording__bar">
        <button
          type="button"
          className="dl-btn"
          onClick={() => {
            if (!active && shown === last) setIndex(0);
            setPlaying(!active);
          }}
        >
          {active ? t('recPause') : t('recPlay')}
        </button>
        <input
          type="range"
          min={0}
          max={last}
          value={shown}
          aria-label={t('recPosition')}
          aria-valuetext={fmtTime(frames[shown].time)}
          onChange={(e) => {
            setPlaying(false);
            setIndex(Number(e.target.value));
          }}
        />
        <time dateTime={frames[shown].time}>{fmtTime(frames[shown].time)}</time>
      </div>
    </details>
  );
}

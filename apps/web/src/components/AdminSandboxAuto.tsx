import { Checkbox, CheckboxGroup, Select, SelectItem } from '@carbon/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { api } from '../api/client';
import { t } from '../i18n/admin';
import { HpsmForm, HpsmSection } from './HpsmForm';
import { HpsmMessage } from './messages';

interface AutoSettings {
  enabled: boolean;
  minutes: number;
  slots: number;
  programs: boolean;
  scripts: boolean;
  documents: boolean;
  reboot: boolean;
  profiles: string[];
}
interface AutoView {
  available: boolean;
  settings: AutoSettings;
  maxActive: number;
  pending: number;
  /** Templates do Windows no runner. */
  profiles: string[];
}

const KEY = ['admin', 'sandbox-auto'];

/** Sandbox automatico no envio (apps/api/src/lib/sandbox-auto.ts). Some com o sandbox desligado. */
export function AdminSandboxAuto() {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { data } = useQuery({
    queryKey: KEY,
    queryFn: () => api.get<AutoView>('/admin/sandbox-auto'),
  });
  if (!data?.available) return null;
  const s = data.settings;
  const save = async (change: Partial<AutoSettings>) => {
    setBusy(true);
    setError(null);
    try {
      queryClient.setQueryData(
        KEY,
        await api.put<AutoView>('/admin/sandbox-auto', { ...s, ...change }),
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const box = (key: 'programs' | 'scripts' | 'documents' | 'reboot', help?: string) => (
    <Checkbox
      id={`sandbox-auto-${key}`}
      labelText={t(`auto.${key}`)}
      helperText={help}
      checked={s[key]}
      disabled={busy || !s.enabled}
      onChange={(_, { checked }) => void save({ [key]: checked })}
    />
  );
  return (
    <HpsmSection title={t('auto.title')} className="dl-form-col">
      {error && <HpsmMessage kind="error">{error}</HpsmMessage>}
      <HpsmForm>
        <Checkbox
          id="sandbox-auto-enabled"
          labelText={t('auto.enabled')}
          helperText={t('auto.enabledHelp')}
          checked={s.enabled}
          disabled={busy}
          onChange={(_, { checked }) => void save({ enabled: checked })}
        />
        {box('programs')}
        {box('scripts')}
        {box('documents', t('auto.documentsHelp'))}
        {box('reboot', t('auto.rebootHelp'))}
        {data.profiles.length > 1 && (
          <CheckboxGroup legendText={t('auto.profiles')} helperText={t('auto.profilesHelp')}>
            {data.profiles.map((p) => (
              <Checkbox
                key={p}
                id={`sandbox-auto-profile-${p}`}
                labelText={p}
                checked={s.profiles.includes(p)}
                disabled={busy || !s.enabled}
                onChange={(_, { checked }) =>
                  void save({
                    profiles: checked ? [...s.profiles, p] : s.profiles.filter((x) => x !== p),
                  })
                }
              />
            ))}
          </CheckboxGroup>
        )}
        <Select
          id="sandbox-auto-minutes"
          labelText={t('auto.minutes')}
          size="sm"
          value={String(s.minutes)}
          disabled={busy || !s.enabled}
          onChange={(e) => void save({ minutes: Number(e.target.value) })}
        >
          {[...new Set([3, 5, 10, 15, 30, 60, s.minutes])]
            .sort((a, b) => a - b)
            .map((m) => (
              <SelectItem key={m} value={String(m)} text={`${m} min`} />
            ))}
        </Select>
        <Select
          id="sandbox-auto-slots"
          labelText={t('auto.slots')}
          helperText={t('auto.slotsHelp', { n: data.maxActive })}
          size="sm"
          value={String(s.slots)}
          disabled={busy || !s.enabled}
          onChange={(e) => void save({ slots: Number(e.target.value) })}
        >
          {Array.from({ length: Math.max(data.maxActive, s.slots) }, (_, i) => i + 1).map((n) => (
            <SelectItem key={n} value={String(n)} text={String(n)} />
          ))}
        </Select>
        {data.pending > 0 && (
          <p className="hpsm-field__help">{t('auto.pending', { n: data.pending })}</p>
        )}
      </HpsmForm>
    </HpsmSection>
  );
}

import type { SandboxArtifacts } from '../api/types';
import { intlLocale } from '../i18n';
import { t } from '../i18n/sandbox';
import { HpsmMessage } from './messages';
import { ArtifactTable } from './SandboxSysmon';

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString(intlLocale());

/** O que o DeepLook fez na VM no lugar da pessoa: os cliques do usuario simulado e o reinicio. */
export function SandboxInteraction({
  interaction,
  reboot,
}: Pick<SandboxArtifacts, 'interaction' | 'reboot'>) {
  return (
    <>
      {reboot?.status === 'FAILED' && <HpsmMessage kind="warning">{t('rebootFailed')}</HpsmMessage>}
      {reboot && reboot.status !== 'FAILED' && (
        <p className="dl-hint-muted" role="status">
          {reboot.status === 'REBOOTING'
            ? t('rebootRunning')
            : reboot.status === 'DONE' && reboot.at
              ? t('rebootDone', { time: fmtTime(reboot.at) })
              : reboot.dueAt
                ? t('rebootDue', { time: fmtTime(reboot.dueAt) })
                : t('rebootWaiting')}
        </p>
      )}
      {interaction && (
        <ArtifactTable
          label={t('clicksTitle')}
          head={[t('clicksTime'), t('process'), t('clicksWindow'), t('clicksButton')]}
          rows={interaction.clicks.map((c) => [
            fmtTime(c.time),
            c.app ?? '—',
            c.window ?? '—',
            c.button,
          ])}
        />
      )}
    </>
  );
}

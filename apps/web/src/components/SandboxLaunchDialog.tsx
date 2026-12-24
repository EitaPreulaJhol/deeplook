import { Checkbox, Select, SelectItem, TextInput } from '@carbon/react';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';

import { api } from '../api/client';
import type { SandboxGuestOs, SandboxNetworkMode } from '../api/types';
import { intlLocale } from '../i18n';
import { t } from '../i18n/sandbox';
import { NETWORK_MODE_HELP, NETWORK_MODE_LABEL } from './sandboxNetworkMode';
import {
  durationChoices,
  formatMinutes,
  type OpenResult,
  readAutoRun,
  saveAutoRun,
  useOpenSandbox,
} from './sandboxOpen';

const AUTO_RUN_HELP = {
  windows: 'autoRunHelp',
  linux: 'autoRunHelpLinux',
  android: 'autoRunHelpAndroid',
} as const;
const REBOOT_LABEL = {
  windows: 'rebootLabel',
  linux: 'rebootLabelLinux',
  android: 'rebootLabelAndroid',
} as const;

const BROWSERS = [
  ['edge', 'Microsoft Edge'],
  ['chrome', 'Google Chrome'],
  ['firefox', 'Mozilla Firefox'],
  ['ie', 'Internet Explorer'],
] as const;

/** Os paises de apps/api/src/lib/sandbox-locale.ts, com o nome no idioma da tela. */
const LOCALES = [
  'pt-BR',
  'en-US',
  'en-GB',
  'es-ES',
  'es-MX',
  'fr-FR',
  'de-DE',
  'it-IT',
  'pl-PL',
  'tr-TR',
  'uk-UA',
  'ru-RU',
  'ar-SA',
  'fa-IR',
  'zh-CN',
  'ja-JP',
  'ko-KR',
];
const localeChoices = () => {
  const names = new Intl.DisplayNames([intlLocale()], { type: 'language' });
  return LOCALES.map((id) => ({ id, name: names.of(id) ?? id })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
};

type Profile = { id: string; active: boolean; os?: SandboxGuestOs };

/**
 * As opcoes de inicio do ambiente isolado, num dialogo aberto pelo botao "Abrir ambiente isolado"
 * da barra de ferramentas da amostra: a execucao automatica (lembrada no navegador) e o botao que
 * inicia. Dialogo nativo em modal: o navegador cuida do foco, do Esc e de devolver o foco ao botao
 * da barra. "Iniciar ambiente" abre a janela do console no mesmo clique (senao o navegador a
 * bloqueia); um erro da API aparece aqui dentro, com o dialogo aberto. Com o teto da duracao e a
 * captura de rede configurada (GET /api/entries/:id/sandbox), tambem a duracao e ligar ou nao a
 * captura (plans/ajustes-usabilidade, item 5).
 */
export function SandboxLaunchDialog({
  entryId,
  sampleName,
  onClose,
  onStarted,
  openConsole = true,
  ttlMinutes,
  captureEnabled = false,
  memoryDumpEnabled = false,
  dllExports = null,
  network = null,
  sampleOs = null,
  apiMonitorAvailable = false,
  link = false,
}: {
  entryId: string;
  sampleName: string;
  /** Teto da duracao (SANDBOX_TTL_MINUTES); sem ele, nao ha escolha de duracao. */
  ttlMinutes?: number;
  /** Captura de rede configurada: a caixa para desliga-la neste ambiente. */
  captureEnabled?: boolean;
  /** O dump de memoria esta ligado no servidor (plans/novas-analises, item 3). */
  memoryDumpEnabled?: boolean;
  /** Funcoes que a DLL exporta; null = a amostra nao e uma DLL. */
  dllExports?: string[] | null;
  /** O sistema em que a amostra roda: o dialogo parte do template dele. */
  sampleOs?: SandboxGuestOs | null;
  /** A amostra e um link: abre no navegador da VM. */
  link?: boolean;
  /** O monitor de API esta na imagem da API. */
  apiMonitorAvailable?: boolean;
  /** Modos de rede do runner; com um so, nao ha escolha. */
  network?: { modes: SandboxNetworkMode[]; default: SandboxNetworkMode } | null;
  /** Abre a janela do console ao iniciar (false dentro da propria janela do console). */
  openConsole?: boolean;
  onClose: () => void;
  /** O ambiente foi pedido (com o aviso, se o navegador bloqueou a janela do console). */
  onStarted: (result: OpenResult) => void;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const startRef = useRef<HTMLButtonElement>(null);
  const [autoRun, setAutoRun] = useState(readAutoRun);
  const [minutes, setMinutes] = useState<number | undefined>(ttlMinutes);
  const [capture, setCapture] = useState(true);
  const [memoryDump, setMemoryDump] = useState(true);
  const [interact, setInteract] = useState(true);
  const [reboot, setReboot] = useState(false);
  const [args, setArgs] = useState('');
  const [dllExport, setDllExport] = useState('');
  const [mode, setMode] = useState<SandboxNetworkMode>(network?.default ?? 'isolated');
  const [tlsInspect, setTlsInspect] = useState(true);
  const choosesNetwork = (network?.modes.length ?? 0) > 1;
  const [apiMonitor, setApiMonitor] = useState(false);
  const [locale, setLocale] = useState('');
  const [browser, setBrowser] = useState('');
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [profile, setProfile] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const opener = useOpenSandbox(entryId);

  useEffect(() => {
    let alive = true;
    void api
      .get<{ default: string; profiles: Profile[] }>('/sandbox/profiles')
      .then((data) => {
        if (!alive) return;
        setProfiles(data.profiles ?? []);
        const all = data.profiles ?? [];
        const active = all.find((p) => p.active);
        // O ativo, a menos que seja de outro sistema e haja um do da amostra.
        const fits = (p: Profile | undefined) => !sampleOs || (p?.os ?? 'windows') === sampleOs;
        setProfile((fits(active) ? active : all.find(fits))?.id ?? active?.id ?? data.default);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [sampleOs]);
  const os = profiles.find((p) => p.id === profile)?.os ?? 'windows';
  const windows = os === 'windows';
  const android = os === 'android';
  /** Um link abre sempre sozinho, e so com o que faz sentido num navegador. */
  const program = !link;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    // O foco inicial na acao principal: o autoFocus do React foca na montagem, antes do
    // showModal, e o navegador entao focaria o primeiro campo (a caixa).
    startRef.current?.focus();
  }, []);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    // "Cancelar" e um botao do form com method=dialog: deixa o navegador fechar.
    if ((e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'cancel') return;
    e.preventDefault();
    setError(null);
    const result = await opener.open(
      {
        autoRun: link || autoRun,
        minutes,
        capture: captureEnabled ? capture : undefined,
        memoryDump: memoryDumpEnabled && program && autoRun && windows ? memoryDump : undefined,
        profile,
        args: program && !android && autoRun && args.trim() ? args.trim() : undefined,
        dllExport:
          autoRun && windows && dllExports && dllExport.trim() ? dllExport.trim() : undefined,
        interact: (link || autoRun) && os !== 'linux' ? interact : undefined,
        apiMonitor: program && autoRun && windows && apiMonitor ? true : undefined,
        reboot: autoRun && reboot ? true : undefined,
        locale: (link || autoRun) && locale ? locale : undefined,
        browser: link && browser ? browser : undefined,
        network: choosesNetwork ? mode : undefined,
        tlsInspect: choosesNetwork && mode === 'internet' ? tlsInspect : undefined,
      },
      openConsole,
    );
    if (result.kind === 'error') {
      setError(result.text);
      return;
    }
    onStarted(result);
    dialogRef.current?.close();
  };

  return (
    <dialog
      ref={dialogRef}
      className="hpsm-modal__box dl-launch-dialog"
      aria-labelledby={titleId}
      onClose={onClose}
    >
      <h2 id={titleId} className="hpsm-modal__head">
        {t('openEnv')}
      </h2>
      <form method="dialog" onSubmit={(e) => void submit(e)}>
        <div className="dl-launch-dialog__body">
          <p>{t('intro')}</p>
          <p>
            <strong>{t('launchSample')}</strong> <code className="dl-mono">{sampleName}</code>
          </p>
          <fieldset className="dl-launch-dialog__options">
            <legend>{t('launchOptions')}</legend>
            {link && <p className="dl-hint-muted">{t('linkHelp')}</p>}
            {program && (
              <Checkbox
                id={`sandbox-autorun-${entryId}`}
                labelText={t('autoRunLabel')}
                helperText={t(AUTO_RUN_HELP[os])}
                checked={autoRun}
                disabled={opener.busy}
                onChange={(_, { checked }) => {
                  setAutoRun(checked);
                  saveAutoRun(checked);
                }}
              />
            )}
            {autoRun && windows && dllExports && (
              <>
                <TextInput
                  id={`sandbox-export-${entryId}`}
                  labelText={t('dllExportLabel')}
                  helperText={t('dllExportHelp')}
                  size="sm"
                  maxLength={200}
                  list={`sandbox-exports-${entryId}`}
                  autoComplete="off"
                  spellCheck={false}
                  value={dllExport}
                  disabled={opener.busy}
                  onChange={(e) => setDllExport(e.target.value)}
                />
                <datalist id={`sandbox-exports-${entryId}`}>
                  {dllExports.map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
              </>
            )}
            {autoRun && program && !android && (
              <TextInput
                id={`sandbox-args-${entryId}`}
                labelText={t('argsLabel')}
                helperText={t('argsHelp')}
                size="sm"
                maxLength={300}
                autoComplete="off"
                spellCheck={false}
                value={args}
                disabled={opener.busy}
                onChange={(e) => setArgs(e.target.value)}
              />
            )}
            {(link || autoRun) && (
              <>
                {os !== 'linux' && (
                  <Checkbox
                    id={`sandbox-interact-${entryId}`}
                    labelText={t('interactLabel')}
                    helperText={t('interactHelp')}
                    checked={interact}
                    disabled={opener.busy}
                    onChange={(_, { checked }) => setInteract(checked)}
                  />
                )}
                {windows && program && apiMonitorAvailable && (
                  <Checkbox
                    id={`sandbox-apimon-${entryId}`}
                    labelText={t('apiLabel')}
                    helperText={t('apiLabelHelp')}
                    checked={apiMonitor}
                    disabled={opener.busy}
                    onChange={(_, { checked }) => setApiMonitor(checked)}
                  />
                )}
                <Checkbox
                  id={`sandbox-reboot-${entryId}`}
                  labelText={t(REBOOT_LABEL[os])}
                  helperText={t('rebootHelp')}
                  checked={reboot}
                  disabled={opener.busy}
                  onChange={(_, { checked }) => setReboot(checked)}
                />
              </>
            )}
            {memoryDumpEnabled && program && windows && (
              <Checkbox
                id={`sandbox-memdump-${entryId}`}
                labelText={t('memoryDumpLabel')}
                helperText={t('memoryDumpHelp')}
                checked={autoRun && memoryDump}
                disabled={opener.busy || !autoRun}
                onChange={(_, { checked }) => setMemoryDump(checked)}
              />
            )}
            {choosesNetwork && (
              <Select
                id={`sandbox-network-${entryId}`}
                labelText={t('netModeLabel')}
                helperText={t(NETWORK_MODE_HELP[mode])}
                size="sm"
                value={mode}
                disabled={opener.busy}
                onChange={(e) => setMode(e.target.value as SandboxNetworkMode)}
              >
                {network!.modes.map((m) => (
                  <SelectItem key={m} value={m} text={t(NETWORK_MODE_LABEL[m])} />
                ))}
              </Select>
            )}
            {choosesNetwork && mode === 'internet' && (
              <Checkbox
                id={`sandbox-tls-${entryId}`}
                labelText={t('tlsInspectLabel')}
                helperText={t('tlsInspectHelp')}
                checked={tlsInspect}
                disabled={opener.busy}
                onChange={(_, { checked }) => setTlsInspect(checked)}
              />
            )}
            {captureEnabled && (
              <Checkbox
                id={`sandbox-capture-${entryId}`}
                labelText={t('captureLabel')}
                helperText={t('captureHelp')}
                checked={capture}
                disabled={opener.busy}
                onChange={(_, { checked }) => setCapture(checked)}
              />
            )}
            {link && (
              <Select
                id={`sandbox-browser-${entryId}`}
                className="dl-launch-dialog__duration"
                labelText={t('browserLabel')}
                helperText={t('browserHelp')}
                size="sm"
                value={browser}
                disabled={opener.busy}
                onChange={(e) => setBrowser(e.target.value)}
              >
                <SelectItem value="" text={t('browserAny')} />
                {BROWSERS.map(([id, name]) => (
                  <SelectItem key={id} value={id} text={name} />
                ))}
              </Select>
            )}
            {(link || autoRun) && (
              <Select
                id={`sandbox-locale-${entryId}`}
                className="dl-launch-dialog__duration"
                labelText={t('localeLabel')}
                helperText={t('localeHelp')}
                size="sm"
                value={locale}
                disabled={opener.busy}
                onChange={(e) => setLocale(e.target.value)}
              >
                <SelectItem value="" text={t('localeTemplate')} />
                {localeChoices().map(({ id, name }) => (
                  <SelectItem key={id} value={id} text={name} />
                ))}
              </Select>
            )}
            {profiles.length > 1 && (
              <Select
                id={`sandbox-profile-${entryId}`}
                className="dl-launch-dialog__duration"
                labelText={t('profileLabel')}
                helperText={t('profileHelp')}
                size="sm"
                value={profile ?? ''}
                disabled={opener.busy}
                onChange={(e) => setProfile(e.target.value)}
              >
                {profiles.map((p) => (
                  <SelectItem
                    key={p.id}
                    value={p.id}
                    text={
                      p.os === 'linux'
                        ? `${p.id} (Linux)`
                        : p.os === 'android'
                          ? `${p.id} (Android)`
                          : p.id
                    }
                  />
                ))}
              </Select>
            )}
            {ttlMinutes !== undefined && (
              <Select
                id={`sandbox-minutes-${entryId}`}
                className="dl-launch-dialog__duration"
                labelText={t('durationLabel')}
                helperText={t('durationHelp')}
                size="sm"
                value={String(minutes ?? ttlMinutes)}
                disabled={opener.busy}
                onChange={(e) => setMinutes(Number(e.target.value))}
              >
                {durationChoices(ttlMinutes).map((m) => (
                  <SelectItem key={m} value={String(m)} text={formatMinutes(m)} />
                ))}
              </Select>
            )}
          </fieldset>
          {error && (
            <p className="dl-launch-dialog__error" role="alert">
              {error}
            </p>
          )}
        </div>
        <div className="hpsm-modal__actions">
          <button type="submit" value="cancel" className="dl-btn" formNoValidate>
            {t('cancel')}
          </button>
          <button
            type="submit"
            value="start"
            className="dl-btn dl-btn--primary"
            disabled={opener.busy}
            ref={startRef}
          >
            {opener.busy ? t('opening') : t('launchStart')}
          </button>
        </div>
      </form>
    </dialog>
  );
}

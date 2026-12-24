/**
 * O pais da vitima: ha malware que so age num pais (um banco brasileiro) e malware que se encerra em
 * outros (a regra de nao atacar a Russia e vizinhos). O idioma, o teclado, o formato, a regiao e o fuso
 * mudam antes de a amostra abrir. O idioma de exibicao do sistema continua o do template: trocar
 * exige o pacote de idioma e outro logon.
 */
export const LOCALES: Record<string, { geo: number; windows: string; iana: string }> = {
  'pt-BR': { geo: 32, windows: 'E. South America Standard Time', iana: 'America/Sao_Paulo' },
  'en-US': { geo: 244, windows: 'Eastern Standard Time', iana: 'America/New_York' },
  'en-GB': { geo: 242, windows: 'GMT Standard Time', iana: 'Europe/London' },
  'es-ES': { geo: 217, windows: 'Romance Standard Time', iana: 'Europe/Madrid' },
  'es-MX': { geo: 166, windows: 'Central Standard Time (Mexico)', iana: 'America/Mexico_City' },
  'fr-FR': { geo: 84, windows: 'Romance Standard Time', iana: 'Europe/Paris' },
  'de-DE': { geo: 94, windows: 'W. Europe Standard Time', iana: 'Europe/Berlin' },
  'it-IT': { geo: 118, windows: 'W. Europe Standard Time', iana: 'Europe/Rome' },
  'pl-PL': { geo: 191, windows: 'Central European Standard Time', iana: 'Europe/Warsaw' },
  'tr-TR': { geo: 235, windows: 'Turkey Standard Time', iana: 'Europe/Istanbul' },
  'uk-UA': { geo: 241, windows: 'FLE Standard Time', iana: 'Europe/Kyiv' },
  'ru-RU': { geo: 203, windows: 'Russian Standard Time', iana: 'Europe/Moscow' },
  'ar-SA': { geo: 205, windows: 'Arab Standard Time', iana: 'Asia/Riyadh' },
  'fa-IR': { geo: 116, windows: 'Iran Standard Time', iana: 'Asia/Tehran' },
  'zh-CN': { geo: 45, windows: 'China Standard Time', iana: 'Asia/Shanghai' },
  'ja-JP': { geo: 122, windows: 'Tokyo Standard Time', iana: 'Asia/Tokyo' },
  'ko-KR': { geo: 134, windows: 'Korea Standard Time', iana: 'Asia/Seoul' },
};
export const LOCALE_IDS = Object.keys(LOCALES) as [string, ...string[]];

/** Na sessao do usuario, antes de abrir a amostra. */
export const windowsLocaleLines = (locale: string | null | undefined): string[] => {
  const l = locale ? LOCALES[locale] : undefined;
  return l
    ? [
        `try { Set-WinUserLanguageList '${locale}' -Force; Set-Culture '${locale}'; Set-WinHomeLocation -GeoId ${l.geo} } catch {}`,
      ]
    : [];
};

/** Como SYSTEM: o fuso e da maquina. */
export const windowsZoneLines = (locale: string | null | undefined): string[] => {
  const l = locale ? LOCALES[locale] : undefined;
  return l ? [`tzutil.exe /s '${l.windows}'`] : [];
};

/** No Linux: o fuso e o LANG que a amostra ve. */
export const linuxLocale = (
  locale: string | null | undefined,
): { lines: string[]; env: string } => {
  const l = locale ? LOCALES[locale] : undefined;
  return l
    ? {
        lines: [`timedatectl set-timezone ${l.iana} 2>/dev/null`],
        env: ` --setenv=LANG=${locale!.replace('-', '_')}.UTF-8`,
      }
    : { lines: [], env: '' };
};

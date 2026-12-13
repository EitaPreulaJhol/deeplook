import type { Pivot } from './pivots';

/**
 * Mutexes dos processos da amostra (docs/roadmap-extracao.pt-BR.md, item 1.1): vem do stream de
 * handles do minidump, lido pelo servico extract. O mutex que a amostra cria para nao rodar duas
 * vezes e um dos indicadores de familia mais estaveis; os que o proprio Windows abre em qualquer
 * processo (WinINet, COM, WIL, MSCTF...) nao dizem nada e ficam marcados como comuns: aparecem na
 * tela, mas nao ligam amostras.
 */

/** Nomes que qualquer processo do Windows tem abertos, comparados sem diferenca de maiusculas. */
const COMMON_PATTERNS: RegExp[] = [
  // Windows Implementation Library: SM0:<pid>:<tamanho>:WilStaging_02 / WilError_03.
  /^(local\\)?sm0:\d+:\d+:wil(staging|error)_\d+$/,
  // WinINet e o cache do Internet Explorer/Edge legado.
  /^(local|global)\\(wininet|_!msfthistory!_|_!shmemory_ssl_!|!ietld!mutex|!privacy!mutex)/,
  /^(local\\)?c:!users!.*!(content\.ie5|history\.ie5|cookies|inetcache|ie)!/,
  /^(local\\)?.*!appdata!local!microsoft!windows!(inetcache|history|inetcookies|webcache)!/,
  /^(local\\)?wininet/,
  // Zonas de seguranca do URLMon.
  /^(local\\)?zone(s|attribute)\w*mutex$/,
  // Text Services Framework (MSCTF), em todo processo com janela.
  /^(local\\)?msctf\./,
  /^(local\\)?ctf\./,
  // Depuracao (OutputDebugString), RAS e o runtime do .NET.
  /^(local\\)?dbwinmutex$/,
  /^(local\\)?raspbfile$/,
  /^(global\\)?(\.net clr networking|clr_perfmon_startupmutex)/,
  /^(local\\)?(rasacd|ras)\w*mutex$/,
  // COM, shell, DirectDraw, DWM e cache de compatibilidade.
  /^(local\\)?(ole[0-9a-f]{16,}|_shuassist\.mtx|shimcachemutex|ddrawdriverobjectlistmutex)$/,
  /^(local\\)?(__ddrawexclmode__|__ddrawcheckexclmode__|ddrawwindowlistmutex)/,
  /^(local\\)?(sessionimmersivecolormutex|crypt32logoffmutex|mutex_dwm_\w+)$/,
  /^(local\\)?cicloadwinstaw\w*$/,
  /^(local\\)?wilerror_\d+$/,
];

const MAX_PIVOTS = 30;

/** O mutex e do proprio Windows (nao identifica a amostra). */
export function isCommonMutex(name: string): boolean {
  const text = name.trim().toLowerCase();
  if (!text) return true;
  return COMMON_PATTERNS.some((re) => re.test(text));
}

/**
 * Os pivos MUTEX de uma amostra: os mutexes de todos os dumps analisados, sem os comuns. O valor
 * fica como o programa escreveu (o nome do mutex diferencia maiusculas no Windows).
 */
export function mutexPivots(results: ({ mutexes?: string[] } | null | undefined)[]): Pivot[] {
  const seen = new Set<string>();
  const out: Pivot[] = [];
  for (const r of results) {
    for (const name of r?.mutexes ?? []) {
      const value = name.trim();
      if (!value || isCommonMutex(value) || seen.has(value)) continue;
      seen.add(value);
      out.push({ kind: 'MUTEX', value: value.slice(0, 512) });
      if (out.length >= MAX_PIVOTS) return out;
    }
  }
  return out;
}

/**
 * O resultado guardado de um dump com `common: true` nos mutexes do proprio Windows, para a tela
 * mostrar primeiro os da amostra. A marca sai na leitura: a lista muda e os dumps antigos acompanham.
 */
export function markCommonMutexes<T>(result: T): T {
  if (!result || typeof result !== 'object') return result;
  const handles = (result as { handles?: unknown }).handles;
  if (!Array.isArray(handles)) return result;
  return {
    ...result,
    handles: handles.map((h: { type?: unknown; name?: unknown }) =>
      h?.type === 'mutex' && typeof h.name === 'string'
        ? { ...h, common: isCommonMutex(h.name) }
        : h,
    ),
  };
}

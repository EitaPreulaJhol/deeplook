import { LINUX_READER } from './linux-reader';
import { linuxLocale } from './sandbox-locale';

/**
 * O sandbox Linux (scripts/qemu-template/setup-linux.sh). O template traz o Sysmon para Linux, que
 * registra por eBPF os mesmos eventos do Windows (processo, conexao, arquivo criado e apagado), no
 * diario do systemd: arvore, linha do tempo, comportamentos, Sigma e comparacao funcionam sem mudanca.
 * Aqui ficam os comandos do agente que mudam de um sistema para o outro. Rodam como root, no clone.
 */

export type GuestOs = 'windows' | 'linux' | 'android';
export const guestOs = (value: unknown): GuestOs =>
  value === 'linux' || value === 'android' ? value : 'windows';

const sh = (script: string): string[] => ['/bin/sh', '-c', script];
/** Texto entre aspas simples do shell. */
export const shQuote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/** Extensoes que so fazem sentido num Linux. */
const LINUX_EXT = /\.(sh|bash|elf|run|so|deb|rpm|pl|ko)$/i;

const ANDROID_EXT = /\.(apk|xapk|apks|apkm)$/i;

/** O sistema em que a amostra roda: ELF e script de shell no Linux, APK no Android, o resto no Windows. */
export function sampleOs(
  filename: string | null | undefined,
  detected: string | null | undefined,
  language?: string | null,
): GuestOs {
  if (detected === 'apk' || ANDROID_EXT.test(filename ?? '')) return 'android';
  if (detected === 'elf') return 'linux';
  if (detected === 'pe') return 'windows';
  if (LINUX_EXT.test(filename ?? '')) return 'linux';
  // Sem extensao, o que o analisador de scripts reconheceu.
  return language === 'shell' && !/\.[a-z0-9]{1,5}$/i.test(filename ?? '') ? 'linux' : 'windows';
}

/** O Sysmon esta registrando? A mesma resposta da conferencia do Windows. */
export const linuxProbeCommand = (): string[] =>
  sh('systemctl is-active --quiet sysmon && echo SYSMON_OK || echo SYSMON_AUSENTE');

/** Le os eventos depois do ultimo registro guardado (lib/linux-reader.ts). */
export const linuxSysmonCommand = (lastRecord: bigint): string[] => [
  '/usr/bin/python3',
  '-c',
  LINUX_READER,
  String(lastRecord),
];

/**
 * Copia a amostra do CD para /tmp, com permissao de execucao, e a abre como root por uma unidade do
 * systemd: o pai dela e o systemd, e nao o agente. ELF e script com `#!` rodam direto; sem `#!`, pelo
 * interpretador da extensao. As mesmas respostas do Windows (AUTORUN_OK|usuario...).
 */
export function linuxAutoRunCommand(
  fileName: string,
  args?: string | null,
  locale?: string | null,
): string[] {
  const place = linuxLocale(locale);
  return sh(
    [
      `name=${shQuote(fileName)}`,
      'mnt=$(mktemp -d)',
      'mount -o ro /dev/sr0 "$mnt" 2>/dev/null',
      '[ -f "$mnt/$name" ] || { umount "$mnt" 2>/dev/null; rmdir "$mnt"; echo AUTORUN_SEM_AMOSTRA; exit 0; }',
      'dst="/tmp/$name"',
      'cp "$mnt/$name" "$dst" && chmod 755 "$dst"',
      'umount "$mnt"; rmdir "$mnt"; eject /dev/sr0 2>/dev/null',
      ...place.lines,
      // Os argumentos do analista, separados como um shell separaria.
      `eval ${shQuote(`set -- ${args?.trim() ?? ''}`)}`,
      `magic=$(head -c 4 "$dst" | od -An -tx1 | tr -d ' \\n')`,
      'case "$magic" in',
      '  7f454c46|2321*) ;;',
      '  *) case "$name" in',
      '       *.py) set -- /usr/bin/python3 "$dst" "$@" ;;',
      '       *.pl) set -- /usr/bin/perl "$dst" "$@" ;;',
      '       *) set -- /bin/bash "$dst" "$@" ;;',
      '     esac; run=1 ;;',
      'esac',
      '[ -n "$run" ] || set -- "$dst" "$@"',
      `unit="session-$(od -An -N3 -tu4 /dev/urandom | tr -d ' ')"`,
      `systemd-run --quiet --unit="$unit" --working-directory=/tmp --setenv=HOME=/root --setenv=PATH="$PATH"${place.env} --property=KillMode=process --property=StandardOutput=null --property=StandardError=null -- "$@"`,
      'code=$?',
      '[ $code -eq 0 ] || { echo "AUTORUN_FALHOU|$code"; exit 0; }',
      'sleep 1',
      // 203: o kernel nao executou o arquivo (arquitetura sem suporte, interpretador ausente).
      '[ "$(systemctl show -p ExecMainStatus --value "$unit" 2>/dev/null)" = 203 ] && { echo "AUTORUN_FALHOU|203"; exit 0; }',
      'echo "AUTORUN_OK|root"',
    ].join('\n'),
  );
}

export const linuxCaCommand = (pem: string): string[] =>
  sh(
    [
      `printf '%s\\n' ${shQuote(pem.trim())} > /usr/local/share/ca-certificates/network-root.crt`,
      'update-ca-certificates >/dev/null 2>&1 && echo CA_OK',
    ].join('\n'),
  );

export const linuxRebootCommand = (): string[] =>
  sh(
    'boot=$(date -u -d "@$(awk \'/^btime/{print $2}\' /proc/stat)" +%Y-%m-%dT%H:%M:%SZ); sync; systemd-run --quiet --on-active=3 /bin/systemctl reboot && echo "REBOOT_OK|$boot" || echo "REBOOT_FAILED|$?"',
  );

export const linuxBootCommand = (): string[] =>
  sh(
    'systemctl is-active --quiet sysmon || exit 0; echo "BOOT|$(date -u -d "@$(awk \'/^btime/{print $2}\' /proc/stat)" +%Y-%m-%dT%H:%M:%SZ)|root"',
  );

/** Tamanho e SHA-256 de um arquivo gravado: as mesmas respostas do Windows (parseDropLine). */
export const linuxDropStatCommand = (path: string, maxBytes: number): string[] =>
  sh(
    [
      `f=${shQuote(path)}`,
      '[ -f "$f" ] || { echo DROP_SUMIU; exit 0; }',
      'size=$(stat -Lc %s -- "$f") || { echo DROP_NEGADO; exit 0; }',
      `[ "$size" -le ${maxBytes} ] || { echo "DROP_GRANDE|$size"; exit 0; }`,
      'sum=$(sha256sum < "$f") || { echo DROP_NEGADO; exit 0; }',
      'echo "DROP_OK|$size|${sum%% *}"',
    ].join('\n'),
  );

export const linuxReadCommand = (path: string, offset: number, length: number): string[] =>
  sh(`tail -c +${offset + 1} -- ${shQuote(path)} | head -c ${length} | base64 -w0`);

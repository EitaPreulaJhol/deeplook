import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { guestRun } from './sandbox-artifacts';
import { runnerFileWrite } from './sandbox-control';
import { shQuote } from './sandbox-linux';
import { LOCALES } from './sandbox-locale';

/**
 * O sandbox Android (scripts/qemu-template/build-android.sh). O template so traz o agente e o Frida; o
 * coletor (androidmon/, em Go) e os ganchos (hooks.js) sao mandados daqui a cada ambiente, entao
 * melhoram junto com a API. O coletor le a auditoria do kernel e escreve os eventos como o Sysmon, e
 * os ganchos escrevem as chamadas como o monitor de API do Windows: arvore, linha do tempo,
 * comportamentos, Sigma e o resto funcionam sem mudanca.
 */

const DIR = '/data/local/.agent';
const DATA = '/data/local/.wu';
const CALLS = `${DATA}/calls`;
const CA = `${DATA}/ca.pem`;
const MON = `${DIR}/mon`;

const binDir = join(process.cwd(), 'androidmon', 'bin');
/** A imagem da API traz os dois compilados. */
export const androidAvailable = (): boolean =>
  ['mon', 'hooks.js'].every((f) => existsSync(join(binDir, f)));

const sh = (script: string): string[] => ['/system/bin/sh', '-c', script];

/** Leva o coletor e os ganchos, uma vez, e o liga. Religa-lo e inofensivo: so um roda. */
export async function prepareAndroid(
  node: string,
  vmid: number,
  locale: string | null,
): Promise<void> {
  const have = await guestRun(
    node,
    vmid,
    sh(`[ -f ${DIR}/ready ] && echo READY || echo NEW`),
    'a preparação do Android',
  );
  if (!have.includes('READY')) {
    for (const file of ['mon', 'hooks.js']) {
      await runnerFileWrite(vmid, `${DIR}/${file}`, readFileSync(join(binDir, file)));
    }
  }
  const place = locale ? LOCALES[locale] : undefined;
  await guestRun(
    node,
    vmid,
    sh(
      [
        `chmod 755 ${MON}; mkdir -p ${CALLS}`,
        `(setsid ${MON} run ${DATA} > ${DATA}/mon.log 2>&1 < /dev/null &)`,
        `[ -f ${DIR}/ready ] && exit 0`,
        // No reinicio, o proprio agente do template liga o coletor, antes dos aplicativos.
        `printf '#!/system/bin/sh\\n${MON} run ${DATA}\\n' > ${DIR}/autostart; chmod 755 ${DIR}/autostart`,
        `touch ${DIR}/ready`,
        // O idioma so entra com o Android religado; o kernel e o agente continuam.
        ...(place
          ? [
              `setprop persist.sys.timezone ${place.iana}; setprop persist.sys.locale ${locale}`,
              '(setsid sh -c "stop; setprop sys.boot_completed 0; start" > /dev/null 2>&1 < /dev/null &)',
            ]
          : []),
      ].join('\n'),
    ),
    'a preparação do Android',
  );
}

/** O Android terminou de subir, e o coletor esta registrando? A mesma resposta do Windows. */
export const androidProbeCommand = (): string[] =>
  sh(
    `[ "$(getprop sys.boot_completed)" = 1 ] && pidof mon > /dev/null && pm path android > /dev/null 2>&1 && echo SYSMON_OK || echo SYSMON_AUSENTE`,
  );

export const androidReadCommand = (lastRecord: bigint): string[] => [
  MON,
  'read',
  DATA,
  String(lastRecord),
];

/**
 * Instala o aplicativo do CD, com as permissoes concedidas, e o abre. Com os ganchos, ele nasce
 * parado, esperando um depurador, e so anda quando eles estao no lugar. Sem icone (o malware costuma
 * esconder o dele), recebe o aviso de que o aparelho ligou. Responde AUTORUN_OK|<pacote>.
 */
export function androidAutoRunCommand(
  fileName: string,
  { hooks, interactMinutes }: { hooks: boolean; interactMinutes: number },
): string[] {
  return sh(
    [
      `name=${shQuote(fileName)}`,
      `mnt=${DATA}/cd; work=${DATA}/apk; rm -rf $work; mkdir -p $mnt $work`,
      'for d in /dev/block/sr0 /dev/sr0; do [ -b $d ] && mount -t iso9660 -o ro $d $mnt && break; done 2>/dev/null',
      '[ -f "$mnt/$name" ] || { umount $mnt 2>/dev/null; echo AUTORUN_SEM_AMOSTRA; exit 0; }',
      'cp "$mnt/$name" $work/app.apk; umount $mnt',
      'before=$(pm list packages -3 | sort)',
      // .xapk, .apks: um zip com varios APKs, instalados numa sessao so.
      'if unzip -l $work/app.apk | grep -q " AndroidManifest.xml$"; then',
      '  out=$(pm install -r -t -g $work/app.apk 2>&1)',
      'else',
      '  unzip -q -o $work/app.apk "*.apk" -d $work/parts 2>/dev/null',
      '  id=$(pm install-create -r -t -g | tr -dc 0-9)',
      '  for p in $(find $work/parts -name "*.apk"); do pm install-write -S $(stat -c %s "$p") $id $(basename "$p") "$p" > /dev/null; done',
      '  out=$(pm install-commit $id 2>&1)',
      'fi',
      'case "$out" in *Success*) ;; *) echo "AUTORUN_APK|$(echo "$out" | grep -o "INSTALL_[A-Z_]*" | head -n 1)"; exit 0 ;; esac',
      'pkg=$(pm list packages -3 | sort | while read -r p; do echo "$before" | grep -qxF "$p" || echo "${p#package:}"; done | head -n 1)',
      '[ -n "$pkg" ] || { echo "AUTORUN_APK|SEM_PACOTE"; exit 0; }',
      // O que o usuario concederia nas telas de configuracao.
      'for op in SYSTEM_ALERT_WINDOW REQUEST_INSTALL_PACKAGES MANAGE_EXTERNAL_STORAGE GET_USAGE_STATS; do appops set "$pkg" $op allow; done 2>/dev/null',
      'main=$(cmd package resolve-activity --brief -c android.intent.category.LAUNCHER "$pkg" 2>/dev/null | tail -n 1)',
      ...(interactMinutes > 0
        ? [`(setsid ${MON} click ${interactMinutes} ${DATA} > /dev/null 2>&1 < /dev/null &)`]
        : []),
      'case "$main" in',
      '  */*)',
      ...(hooks
        ? [
            '    am start -D -n "$main" > /dev/null 2>&1',
            '    for i in $(seq 40); do pid=$(pidof "$pkg"); [ -n "$pid" ] && break; sleep 0.5; done',
            `    [ -n "$pid" ] && (setsid ${MON} hook ${DIR}/inj ${DIR}/hooks.js ${CALLS} \${pid%% *} > ${DATA}/hook.log 2>&1 < /dev/null &)`,
          ]
        : ['    am start -n "$main" > /dev/null 2>&1']),
      '    ;;',
      '  *) am broadcast -a android.intent.action.BOOT_COMPLETED -p "$pkg" --include-stopped-packages > /dev/null 2>&1 ;;',
      'esac',
      'echo "AUTORUN_OK|$pkg"',
    ].join('\n'),
  );
}

export async function trustAndroidCa(node: string, vmid: number, pem: string): Promise<string> {
  await runnerFileWrite(vmid, CA, Buffer.from(pem));
  return guestRun(node, vmid, [MON, 'trust', CA], 'a instalação da CA do sandbox');
}

export const androidCallsCommand = (offsets: Record<string, number>): string[] => [
  MON,
  'calls',
  CALLS,
  ...Object.entries(offsets)
    .filter(([pid, n]) => /^\d+$/.test(pid) && Number.isSafeInteger(n))
    .map(([pid, n]) => `${pid}:${n}`),
];

export const androidClicksCommand = (): string[] =>
  sh(`head -n 300 ${DATA}/clicks.jsonl 2>/dev/null`);

const BOOT = 'date -u -d "@$(awk \'/^btime/{print $2}\' /proc/stat)" +%Y-%m-%dT%H:%M:%SZ';
export const androidRebootCommand = (): string[] =>
  sh(
    // Se um aplicativo prender o desligamento do Android, depois de um minuto vai na marra.
    `sync; (setsid sh -c "sleep 3; reboot & sleep 60; sync; echo b > /proc/sysrq-trigger" > /dev/null 2>&1 < /dev/null &); echo "REBOOT_OK|$(${BOOT})"`,
  );
export const androidBootCommand = (): string[] =>
  sh(
    `[ "$(getprop sys.boot_completed)" = 1 ] && pidof mon > /dev/null || exit 0; echo "BOOT|$(${BOOT})|android"`,
  );

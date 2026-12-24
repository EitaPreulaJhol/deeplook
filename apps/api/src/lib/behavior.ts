import type { ApiArg } from './api-monitor';
import { normalizeTechniques } from './attack';
import { hostIndicator } from './ioc-normalize';
import { eventOwners, type NetworkEvent, networkEvents } from './network-events';
import { type NetworkOwners, networkOwners } from './network-owners';
import { prisma } from './prisma';
import { type SampleTree } from './sample-tree';
import { type ScriptView, scriptViews } from './sandbox-scripts';
import type { ScriptFinding } from './script-analysis';
import { apiTime, sysmonOffset } from './sysmon-store';

/**
 * O que a amostra fez, em linguagem de gente: assinaturas de comportamento sobre os eventos do
 * Sysmon dos processos dela. As regras Sigma dizem o nome da deteccao, para quem ja conhece; aqui
 * cada comportamento vira uma frase na tela ("apaga as copias de seguranca do Windows"), com os
 * eventos que a provam e a tecnica do ATT&CK. A frase fica no dicionario do front, pelo `id`.
 *
 * So entra o que o Sysmon registra. Ele nao registra leitura de arquivo: um ladrao de senhas que le
 * o cofre do navegador direto, sem copiar, nao aparece aqui.
 */

export type BehaviorLevel = 'high' | 'medium' | 'low';

export interface BehaviorEvent {
  eventId: number;
  time: Date;
  image: string | null;
  data: Record<string, string | null>;
}

export interface BehaviorEvidence {
  time: string;
  image: string | null;
  pid: number | null;
  /** A linha de comando, o arquivo, a chave ou o destino. Texto da VM: nunca HTML. */
  text: string;
}

export interface Behavior {
  id: string;
  level: BehaviorLevel;
  techniques: string[];
  /** Provas diferentes; `evidence` traz as primeiras. */
  count: number;
  evidence: BehaviorEvidence[];
}

interface Rule {
  id: string;
  level: BehaviorLevel;
  techniques: string[];
  /** Quantas provas diferentes bastam (padrao 1). */
  min?: number;
  /** A prova, se o evento casa. */
  match: (e: BehaviorEvent, ctx: Context) => string | null | undefined | false;
  /** O que conta como prova diferente (padrao: o texto dela). */
  key?: (e: BehaviorEvent, text: string) => string;
}

interface Context {
  /** Arquivos gravados pela amostra ate aqui (minusculas). */
  written: Set<string>;
  /** Imagens dos processos da amostra (minusculas): apagar uma delas e se apagar. */
  own: Set<string>;
  /** SHA-256 de cada programa da amostra que rodou, com o caminho da primeira vez. */
  hashes: Map<string, string>;
  /** Enderecos que o DNS respondeu na execucao. */
  resolved: Set<string>;
}

const EVIDENCE_MAX = 5;
const TEXT_MAX = 500;

const cmd =
  (re: RegExp): Rule['match'] =>
  (e) =>
    e.eventId === 1 && re.test(e.data.CommandLine ?? '') && e.data.CommandLine;
const file =
  (re: RegExp): Rule['match'] =>
  (e) =>
    e.eventId === 11 && re.test(e.data.TargetFilename ?? '') && e.data.TargetFilename;
/** Valor gravado no registro (13): a chave e, se pedido, o valor. */
const reg =
  (key: RegExp, value?: RegExp): Rule['match'] =>
  (e) =>
    e.eventId === 13 &&
    key.test(e.data.TargetObject ?? '') &&
    (!value || value.test(e.data.Details ?? '')) &&
    `${e.data.TargetObject}${e.data.Details ? ` = ${e.data.Details}` : ''}`;
/** Nome procurado no DNS, ou o destino da conexao. */
const host =
  (re: RegExp): Rule['match'] =>
  (e) => {
    const name =
      e.eventId === 22 ? e.data.QueryName : e.eventId === 3 && e.data.DestinationHostname;
    return name && re.test(name) && name;
  };
const any =
  (...matches: Rule['match'][]): Rule['match'] =>
  (e, ctx) => {
    for (const m of matches) {
      const text = m(e, ctx);
      if (text) return text;
    }
    return null;
  };

/** Destino publico de uma conexao (3): `ip:porta`. */
const publicPeer = (e: BehaviorEvent): string | null => {
  const ip = e.eventId === 3 ? e.data.DestinationIp : null;
  // Na internet simulada, o endereco e o que o gateway inventou: a tentativa vale do mesmo jeito.
  return ip && (hostIndicator(ip) || /^198\.1[89]\./.test(ip))
    ? `${ip}:${e.data.DestinationPort ?? '?'}`
    : null;
};

const sha256Of = (e: BehaviorEvent): string | undefined =>
  /SHA256=([0-9A-F]{64})/i.exec(e.data.Hashes ?? '')?.[1].toLowerCase();
const OFFICE = /\\(?:winword|excel|powerpnt|onenote|outlook|mspub|msaccess|eqnedt32)\.exe$/i;
/** Portas de administracao e de compartilhamento: muitos destinos numa delas e varredura. */
const SCANNED = new Set(['22', '23', '135', '139', '445', '1433', '3306', '3389', '5555', '5900']);
const EXECUTABLE = /\.(exe|dll|scr|com|pif|sys|cpl|ps1|bat|cmd|vbs|vbe|js|jse|wsf|hta|msi|jar)$/i;
const DISCOVERY =
  /(?:^|[\\"\s])(whoami|systeminfo|ipconfig|tasklist|quser|qwinsta|netstat|nltest|arp|hostname|route|klist|wevtutil\s+qe|wmic\s+(?:os|computersystem|bios|cpu|logicaldisk|diskdrive|process|product|useraccount|startup))(?:\.exe)?(?=["\s]|$)|\bnet1?(?:\.exe)?"?\s+(?:view|user|group|localgroup|config|accounts|share)\b/i;

export const BEHAVIOR_RULES: Rule[] = [
  // ---- entrada
  {
    // Um documento que abre um interpretador ou um programa do Windows que carrega codigo.
    id: 'officeRuns',
    level: 'high',
    techniques: ['T1204.002'],
    match: (e) =>
      e.eventId === 1 &&
      OFFICE.test(e.data.ParentImage ?? '') &&
      /\\(?:cmd|powershell|pwsh|wscript|cscript|mshta|rundll32|regsvr32|certutil|bitsadmin|msbuild|installutil|wmic|curl|schtasks|explorer)\.exe$/i.test(
        e.data.Image ?? '',
      ) &&
      (e.data.CommandLine ?? e.data.Image),
  },
  // ---- impacto
  {
    id: 'deleteBackups',
    level: 'high',
    techniques: ['T1490'],
    match: cmd(
      /vssadmin.*(delete|resize)\s+shadow|shadowcopy.*(delete|remove)|win32_shadowcopy.*(delete|remove)|wbadmin.*delete|bcdedit.*(recoveryenabled\s+no|ignoreallfailures)|reagentc.*\/disable/i,
    ),
  },
  {
    // O mesmo final acrescentado a muitos arquivos com extensao conhecida (nota.docx.xyz).
    id: 'massEncrypt',
    level: 'high',
    techniques: ['T1486'],
    min: 15,
    match: file(
      /\.(docx?|xlsx?|pptx?|pdf|txt|rtf|csv|jpe?g|png|zip|7z|sql|mdb|accdb|pst|psd|html?|xml|json)\.(?!lnk$|tmp$|bak$|partial$)[\w-]{2,20}$/i,
    ),
  },
  {
    id: 'ransomNote',
    level: 'high',
    techniques: ['T1486'],
    match: file(
      /[\\/][^\\/]*(decrypt|restore[-_ ]?(my|your)?[-_ ]?files|recover[-_ ]?(my|your)?[-_ ]?files|ransom|how[-_ ]to[-_ ](back|restore|recover)|your[-_ ]files)[^\\]*\.(txt|html?|hta|rtf)$/i,
    ),
  },
  {
    id: 'changeWallpaper',
    level: 'medium',
    techniques: ['T1491.001'],
    match: reg(/\\Control Panel\\Desktop\\Wallpaper$/i),
  },
  {
    id: 'stopServices',
    level: 'medium',
    techniques: ['T1489'],
    match: cmd(
      /\b(net1?(\.exe)?"?\s+stop|sc(\.exe)?"?\s+(stop|delete)|Stop-Service|taskkill(\.exe)?"?\s.*\/im)\b/i,
    ),
  },
  // ---- defesas
  {
    id: 'disableDefender',
    level: 'high',
    techniques: ['T1685'],
    match: any(
      cmd(
        /(Set|Add)-MpPreference|(sc|net1?)(\.exe)?"?\s+(stop|delete|config)\s+"?(windefend|wdnissvc|sense|wscsvc)|MpCmdRun.*-RemoveDefinitions/i,
      ),
      reg(/\\Windows Defender\\.*(Disable\w+|Exclusions\\.+)$/i, /^(?!DWORD \(0x00000000\)$)/i),
    ),
  },
  {
    id: 'disablesUpdates',
    level: 'medium',
    techniques: ['T1685'],
    match: any(
      reg(/\\WindowsUpdate\\AU\\(?:NoAutoUpdate|AUOptions)$/i),
      cmd(
        /\b(?:sc|net1?)(?:\.exe)?"?\s+(?:stop|config|delete)\s+"?(?:wuauserv|usosvc|waasmedicsvc)/i,
      ),
    ),
  },
  {
    id: 'editsHosts',
    level: 'high',
    techniques: ['T1565.001'],
    match: file(/\\drivers\\etc\\hosts$/i),
  },
  {
    id: 'changeFirewall',
    level: 'medium',
    techniques: ['T1686.003'],
    match: cmd(
      /netsh.*(advfirewall|firewall)\s.*(add|set|delete)|New-NetFirewallRule|Set-NetFirewall/i,
    ),
  },
  {
    id: 'clearLogs',
    level: 'high',
    techniques: ['T1685.005'],
    match: cmd(/wevtutil(\.exe)?"?\s+(cl|clear-log)\b|Clear-EventLog|usn\s+deletejournal/i),
  },
  {
    id: 'bypassUac',
    level: 'high',
    techniques: ['T1548.002'],
    match: any(
      reg(/\\(ms-settings|mscfile|exefile|Folder)\\shell\\open\\command\\/i),
      reg(/\\Policies\\System\\(EnableLUA|ConsentPromptBehaviorAdmin)$/i, /0x00000000/),
    ),
  },
  {
    id: 'rootCertificate',
    level: 'high',
    techniques: ['T1553.004'],
    match: any(
      cmd(/certutil.*-addstore.*root|Import-Certificate.*\\Root/i),
      reg(/\\SystemCertificates\\(Root|AuthRoot)\\Certificates\\/i),
    ),
  },
  // ---- credenciais
  {
    id: 'readLsass',
    level: 'high',
    techniques: ['T1003.001'],
    match: any(
      (e) => {
        // 0x10 = PROCESS_VM_READ: ler a memoria, e nao so consultar o processo.
        if (e.eventId !== 10 || !/\\lsass\.exe$/i.test(e.data.TargetImage ?? '')) return null;
        return (Number(e.data.GrantedAccess) & 0x10) !== 0
          ? `${e.data.TargetImage} (${e.data.GrantedAccess})`
          : null;
      },
      cmd(/comsvcs(\.dll)?\W.*(MiniDump|#\+?24)|procdump.*lsass/i),
    ),
  },
  {
    id: 'dumpSam',
    level: 'high',
    techniques: ['T1003.002'],
    match: cmd(
      /\breg(\.exe)?"?\s+(save|export)\s+"?(hklm|hkey_local_machine)\\(sam|security|system)\b/i,
    ),
  },
  {
    id: 'browserCredentials',
    level: 'high',
    techniques: ['T1555.003', 'T1539'],
    match: any(
      // A copia do cofre do navegador numa pasta que nao e a do perfil dele.
      (e) => {
        const path = e.eventId === 11 ? (e.data.TargetFilename ?? '') : '';
        return (
          /(Login Data|Web Data|logins\.json|key4\.db|cookies\.sqlite)[^\\]*$/i.test(path) &&
          !/\\User Data\\|\\Profiles\\/i.test(path) &&
          path
        );
      },
      cmd(/\\Login Data\b|logins\.json|key4\.db|cookies\.sqlite/i),
    ),
  },
  {
    id: 'wifiPasswords',
    level: 'high',
    techniques: ['T1016.002'],
    match: cmd(/netsh.*wlan.*(?:key\s*=\s*clear|export\s+profile)/i),
  },
  // ---- injecao
  {
    id: 'injectThread',
    level: 'high',
    techniques: ['T1055'],
    match: (e) => e.eventId === 8 && (e.data.TargetImage ?? '?'),
  },
  {
    id: 'tamperProcess',
    level: 'high',
    techniques: ['T1055.012'],
    match: (e) =>
      e.eventId === 25 && `${e.data.Image ?? '?'}${e.data.Type ? ` (${e.data.Type})` : ''}`,
  },
  // ---- persistencia
  {
    id: 'autorun',
    level: 'high',
    techniques: ['T1547.001'],
    match: any(
      reg(/\\CurrentVersion\\(Policies\\Explorer\\)?Run(Once|OnceEx|Services)?\\/i),
      file(/\\Start Menu\\Programs\\Startup\\/i),
    ),
  },
  {
    id: 'winlogon',
    level: 'high',
    techniques: ['T1547.004'],
    match: reg(/\\Winlogon\\(Shell|Userinit|Notify)/i),
  },
  {
    id: 'scheduledTask',
    level: 'medium',
    techniques: ['T1053.005'],
    match: cmd(/schtasks(\.exe)?"?\s.*\/create|Register-ScheduledTask|New-ScheduledTask\b/i),
  },
  {
    id: 'createService',
    level: 'medium',
    techniques: ['T1543.003'],
    match: any(
      cmd(/\bsc(\.exe)?"?\s+(\\\\\S+\s+)?create\b|New-Service\b/i),
      reg(/\\Services\\[^\\]+\\(ImagePath|Parameters\\ServiceDll)$/i),
    ),
  },
  {
    id: 'wmiSubscription',
    level: 'high',
    techniques: ['T1546.003'],
    match: (e) =>
      [19, 20, 21].includes(e.eventId) &&
      (e.data.Destination ?? e.data.Query ?? e.data.Consumer ?? e.data.Name ?? 'WMI'),
  },
  {
    id: 'appInitDll',
    level: 'high',
    techniques: ['T1546.010'],
    match: reg(
      /\\Windows NT\\CurrentVersion\\Windows\\(?:AppInit_DLLs|LoadAppInit_DLLs)$/i,
      /^(?!DWORD \(0x00000000\)$|\(Empty\)$)./i,
    ),
  },
  {
    // Uma extensao gravada direto na pasta do perfil, por fora da loja.
    id: 'browserExtension',
    level: 'high',
    techniques: ['T1176'],
    match: any(
      (e) =>
        e.eventId === 11 &&
        !/\\(?:chrome|msedge|brave|firefox|opera|vivaldi)\.exe$/i.test(e.data.Image ?? '') &&
        /\\User Data\\[^\\]+\\Extensions\\|\\Profiles\\[^\\]+\\extensions\\/i.test(
          e.data.TargetFilename ?? '',
        ) &&
        e.data.TargetFilename,
      cmd(/--load-extension=/i),
      reg(/\\ExtensionInstallForcelist\\/i),
    ),
  },
  {
    id: 'hijackDebugger',
    level: 'high',
    techniques: ['T1546.012'],
    match: reg(/\\Image File Execution Options\\[^\\]+\\(Debugger|GlobalFlag|VerifierDlls)$/i),
  },
  {
    id: 'createUser',
    level: 'high',
    techniques: ['T1136.001'],
    match: cmd(
      /\bnet1?(\.exe)?"?\s+(user|localgroup)\s.*\/add|New-LocalUser|Add-LocalGroupMember/i,
    ),
  },
  // ---- execucao e disfarce
  {
    id: 'obfuscatedPowershell',
    level: 'high',
    techniques: ['T1059.001', 'T1027.010'],
    match: cmd(
      /(powershell|pwsh).*(\s-e[ncodema]*\s+["']?[A-Za-z0-9+/=]{16,}|FromBase64String|\bIEX\b|Invoke-Expression)/i,
    ),
  },
  {
    // So a janela escondida: o -ExecutionPolicy Bypass sozinho, muito instalador usa.
    id: 'hiddenPowershell',
    level: 'medium',
    techniques: ['T1059.001', 'T1564.003'],
    match: cmd(/\b(?:powershell|pwsh)(?:\.exe)?\b.*\s[-/]w[a-z]*\s+["']?(?:hidden|1\b)/i),
  },
  {
    id: 'decodesFile',
    level: 'medium',
    techniques: ['T1140'],
    match: cmd(/certutil.*\s[-/]decode(?:hex)?\b/i),
  },
  {
    // O .NET compila sozinho para o PowerShell: so conta aberto por outro programa.
    id: 'compilesCode',
    level: 'medium',
    techniques: ['T1027.004'],
    match: (e) =>
      e.eventId === 1 &&
      /\\(?:csc|vbc|jsc)\.exe$/i.test(e.data.Image ?? '') &&
      !/\\(?:powershell|pwsh|msbuild)\.exe$/i.test(e.data.ParentImage ?? '') &&
      e.data.CommandLine,
  },
  {
    // O mesmo programa, de outra pasta: a copia que fica na maquina.
    id: 'runsCopy',
    level: 'medium',
    techniques: ['T1036.005'],
    match: (e, ctx) => {
      const sha = e.eventId === 1 && sha256Of(e);
      const first = sha && ctx.hashes.get(sha);
      return first && first !== (e.data.Image ?? '').toLowerCase() && e.data.Image;
    },
  },
  {
    id: 'hidesFiles',
    level: 'medium',
    techniques: ['T1564.001'],
    match: cmd(/\battrib(?:\.exe)?"?\s.*\+[hs]\b/i),
  },
  {
    id: 'changesPermissions',
    level: 'medium',
    techniques: ['T1222.001'],
    match: cmd(
      /\b(?:icacls|cacls|xcacls)(?:\.exe)?"?\s.*\/(?:grant|deny|reset|setowner|inheritance|[gpd]\b)|\btakeown(?:\.exe)?"?\s/i,
    ),
  },
  {
    // Zone.Identifier e a marca de arquivo baixado, que o proprio Windows grava.
    id: 'hidesInStream',
    level: 'medium',
    techniques: ['T1564.004'],
    match: (e) =>
      e.eventId === 15 &&
      /^[A-Z]:\\.*:[^\\:]+/i.test(e.data.TargetFilename ?? '') &&
      !/:(?:Zone\.Identifier|SmartScreen|\$DATA)(?::\$DATA)?$/i.test(e.data.TargetFilename ?? '') &&
      e.data.TargetFilename,
  },
  {
    id: 'downloadTool',
    level: 'high',
    techniques: ['T1105'],
    match: cmd(
      /certutil.*(-|\/)(urlcache|verifyctl)|bitsadmin.*\/(transfer|addfile)|Start-BitsTransfer|DownloadString|DownloadFile|DownloadData|(Invoke-WebRequest|Invoke-RestMethod|\biwr\b|\birm\b|\bcurl(\.exe)?\b|\bwget\b).*https?:/i,
    ),
  },
  {
    id: 'windowsProxy',
    level: 'medium',
    techniques: ['T1218'],
    match: cmd(
      /mshta(\.exe)?"?\s+.*(https?:|javascript:|vbscript:)|regsvr32.*(scrobj|\/i:http|\\(Temp|Public|ProgramData|AppData|Downloads)\\)|rundll32.*(javascript:|\\(Temp|Public|ProgramData|AppData)\\)|(installutil|regasm|regsvcs|msbuild|cmstp)(\.exe)?"?\s.*\\(Temp|Public|ProgramData|AppData)\\/i,
    ),
  },
  {
    id: 'runDropped',
    level: 'medium',
    techniques: ['T1204.002'],
    match: (e, ctx) =>
      e.eventId === 1 && ctx.written.has((e.data.Image ?? '').toLowerCase()) && e.data.Image,
  },
  {
    id: 'dropExecutable',
    level: 'medium',
    techniques: ['T1105'],
    match: (e) =>
      e.eventId === 11 &&
      EXECUTABLE.test(e.data.TargetFilename ?? '') &&
      // Arquivo que o proprio PowerShell cria para testar a politica de execucao.
      !/__PSScriptPolicyTest_/i.test(e.data.TargetFilename ?? '') &&
      e.data.TargetFilename,
  },
  {
    id: 'fakeSystemFile',
    level: 'high',
    techniques: ['T1036.005'],
    match: (e) => {
      const path =
        (e.eventId === 11 ? e.data.TargetFilename : e.eventId === 1 && e.data.Image) || '';
      return (
        /\\(svchost|lsass|csrss|winlogon|services|smss|explorer|taskhostw|dllhost|conhost|spoolsv|RuntimeBroker)\.exe$/i.test(
          path,
        ) &&
        !/^[A-Z]:\\Windows\\(explorer\.exe$|(System32|SysWOW64|WinSxS)\\)/i.test(path) &&
        path
      );
    },
  },
  {
    id: 'deleteItself',
    level: 'high',
    techniques: ['T1070.004'],
    match: (e, ctx) => {
      if (e.eventId === 23 || e.eventId === 26) {
        const path = e.data.TargetFilename ?? '';
        return ctx.own.has(path.toLowerCase()) && path;
      }
      const line = e.eventId === 1 ? (e.data.CommandLine ?? '') : '';
      if (!/\b(del|erase|Remove-Item)\b/i.test(line)) return null;
      const lower = line.toLowerCase();
      return [...ctx.own].some((own) => lower.includes(own)) && line;
    },
  },
  {
    id: 'loadDriver',
    level: 'high',
    techniques: ['T1014', 'T1543.003'],
    match: file(/\.sys$/i),
  },
  {
    id: 'delayExecution',
    level: 'low',
    techniques: ['T1497.003'],
    match: cmd(
      /\btimeout(\.exe)?"?\s+(\/t\s+)?\d+|\bping(\.exe)?"?\s.*-n\s+\d+|Start-Sleep|\bchoice(\.exe)?"?\s.*\/t\b/i,
    ),
  },
  // ---- descoberta
  {
    id: 'recon',
    level: 'medium',
    techniques: ['T1082', 'T1033', 'T1016'],
    // Um comando so todo instalador roda; tres diferentes sao um reconhecimento.
    min: 3,
    match: cmd(DISCOVERY),
    key: (_e, text) =>
      (DISCOVERY.exec(text)?.[0] ?? text).replace(/[\\"\s]|\.exe/gi, '').toLowerCase(),
  },
  {
    id: 'securityProducts',
    level: 'medium',
    techniques: ['T1518.001'],
    match: cmd(
      /AntiVirusProduct|SecurityCenter2|Get-MpComputerStatus|findstr.*(avast|kaspersky|bitdefender|sophos)/i,
    ),
  },
  {
    id: 'externalIp',
    level: 'medium',
    techniques: ['T1016'],
    match: host(
      /(^|\.)(ipify\.org|ip-api\.com|ipinfo\.io|icanhazip\.com|ifconfig\.me|checkip\.(amazonaws\.com|dyndns\.org)|wtfismyip\.com|myexternalip\.com|ident\.me|geoplugin\.net|freegeoip\.app|ipwho\.is|api\.myip\.com)$/i,
    ),
  },
  // ---- rede
  {
    id: 'tor',
    level: 'high',
    techniques: ['T1090.003'],
    match: any(
      host(/\.onion$|(^|\.)torproject\.org$|\.(onion|tor2web)\.\w+$/i),
      (e) => e.eventId === 1 && /\\tor\.exe$/i.test(e.data.Image ?? '') && e.data.Image,
    ),
  },
  {
    id: 'publicService',
    level: 'medium',
    techniques: ['T1102'],
    match: host(
      /(^|\.)(api\.telegram\.org|t\.me|discord(app)?\.com|pastebin\.com|paste\.ee|rentry\.co|raw\.githubusercontent\.com|gist\.github\.com|transfer\.sh|gofile\.io|file\.io|catbox\.moe|anonfiles\.com|mega\.(nz|co\.nz)|api\.dropboxapi\.com|steamcommunity\.com|script\.google\.com|ngrok(-free)?\.(io|app|dev)|trycloudflare\.com|workers\.dev)$/i,
    ),
  },
  {
    id: 'dynamicDns',
    level: 'medium',
    techniques: ['T1071.001'],
    match: host(
      /\.(duckdns\.org|no-ip\.(org|biz|com|info)|ddns\.net|hopto\.org|zapto\.org|sytes\.net|dynu\.net|servebeer\.com|myftp\.(org|biz)|portmap\.(io|host))$/i,
    ),
  },
  {
    id: 'cryptoMiner',
    level: 'high',
    techniques: ['T1496'],
    match: any(
      cmd(/stratum\+(tcp|ssl)|--donate-level|\bxmrig\b|--algo[= ](rx|cn|kawpow|ethash)/i),
      host(
        /(^|\.)(\w*pool\w*\.(minexmr|supportxmr|nanopool|hashvault|2miners)\.\w+|(supportxmr|minexmr|nanopool|moneroocean|hashvault|2miners)\.\w+)$/i,
      ),
    ),
  },
  {
    id: 'oddPort',
    level: 'medium',
    techniques: ['T1571'],
    match: (e) => {
      const peer = publicPeer(e);
      const port = Number(e.data.DestinationPort);
      return peer &&
        port &&
        ![21, 25, 53, 80, 110, 123, 143, 443, 465, 587, 993, 995].includes(port)
        ? peer
        : null;
    },
  },
  {
    id: 'scansNetwork',
    level: 'high',
    techniques: ['T1046'],
    min: 10,
    match: (e) =>
      e.eventId === 3 &&
      SCANNED.has(e.data.DestinationPort ?? '') &&
      e.data.DestinationIp &&
      `${e.data.DestinationIp}:${e.data.DestinationPort}`,
  },
  {
    // Endereco escrito no proprio programa: nenhum nome foi consultado.
    id: 'directIp',
    level: 'low',
    techniques: ['T1071'],
    match: (e, ctx) => {
      const ip = e.data.DestinationIp ?? '';
      return !/^198\.1[89]\./.test(ip) && !ctx.resolved.has(ip) && publicPeer(e);
    },
  },
  // ---- Linux (lib/sandbox-linux.ts)
  {
    id: 'linuxCron',
    level: 'high',
    techniques: ['T1053.003'],
    match: any(file(/^\/(?:etc|var\/spool)\/cron/), cmd(/\bcrontab\b(?!\s+-l)/)),
  },
  {
    id: 'linuxService',
    level: 'high',
    techniques: ['T1543.002'],
    match: any(
      file(
        /^\/(?:etc|lib|usr\/lib)\/systemd\/.*\.(?:service|timer)$|^\/etc\/(?:init\.d\/|rc\.local)/,
      ),
      cmd(/\bsystemctl\s+(?:--now\s+)?enable\b|\bupdate-rc\.d\b|\bchkconfig\b.*\bon\b/),
    ),
  },
  {
    id: 'linuxShellStartup',
    level: 'high',
    techniques: ['T1546.004'],
    match: file(/\/\.(?:bashrc|bash_profile|profile|zshrc)$|^\/etc\/(?:profile|bash\.bashrc)/),
  },
  {
    id: 'sshKeys',
    level: 'high',
    techniques: ['T1098.004'],
    match: any(file(/\/\.ssh\/authorized_keys/), cmd(/authorized_keys/)),
  },
  {
    id: 'ldPreload',
    level: 'high',
    techniques: ['T1574.006'],
    match: any(file(/^\/etc\/ld\.so\.preload$/), cmd(/\/etc\/ld\.so\.preload/)),
  },
  {
    id: 'kernelModule',
    level: 'high',
    techniques: ['T1547.006'],
    match: any(file(/^\/.*\.ko$/), cmd(/(?:^|[\s/])(?:insmod|modprobe)\s+\S/)),
  },
  {
    id: 'reverseShell',
    level: 'high',
    techniques: ['T1059.004'],
    match: cmd(/\/dev\/(?:tcp|udp)\/|\b(?:nc|ncat|netcat)\b.*\s-\w*[ec]\s|\bsh\s+-i\b|pty\.spawn/),
  },
  {
    id: 'linuxDownload',
    level: 'high',
    techniques: ['T1105'],
    match: cmd(/(?:^|[\s/])(?:curl|wget|tftp|ftpget)\s.*(?:https?|t?ftp):\/\/|(?:^|[\s/])tftp\s+-/),
  },
  {
    id: 'linuxPasswords',
    level: 'high',
    techniques: ['T1003.008'],
    match: cmd(/\/etc\/(?:shadow|gshadow)\b/),
  },
  {
    id: 'linuxDefenses',
    level: 'high',
    techniques: ['T1686'],
    match: cmd(
      /\bip6?tables\b.*(?:\s-F\b|--flush|ACCEPT)|\bufw\s+disable|\bsetenforce\s+0|\bsystemctl\s+(?:stop|disable)\s+\S*(?:firewalld|apparmor|auditd|ufw)/,
    ),
  },
  {
    id: 'linuxHistory',
    level: 'high',
    techniques: ['T1070.003'],
    match: any(
      cmd(/\bhistory\s+-c\b|HISTFILE|\.(?:bash|zsh)_history/),
      (e) =>
        e.eventId === 23 && /_history$/.test(e.data.TargetFilename ?? '') && e.data.TargetFilename,
    ),
  },
  {
    id: 'linuxImmutable',
    level: 'medium',
    techniques: ['T1222.002'],
    match: cmd(/\bchattr\s+[-+]\w*i/),
  },
  {
    // Mineradores e botnets derrubam os concorrentes: um kill so nao diz nada.
    id: 'linuxKills',
    level: 'medium',
    techniques: ['T1489'],
    min: 3,
    match: cmd(/(?:^|[\s/])(?:pkill|killall|kill\s+-9)\s+\S/),
  },
  {
    id: 'linuxHidden',
    level: 'medium',
    techniques: ['T1564.001'],
    match: file(/^\/(?:tmp|var\/tmp|dev\/shm|usr|etc|opt)\/(?:.*\/)?\.[^/.][^/]*$/),
  },
  {
    id: 'linuxRecon',
    level: 'low',
    techniques: ['T1082'],
    min: 3,
    match: cmd(
      /^\S*(?:uname|lscpu|nproc|lsb_release|whoami|id|last|w|df|free|ifconfig|ip|hostname)(?:\s+-?\w*){0,2}$|\/proc\/(?:cpuinfo|meminfo|version)|\/etc\/(?:os-release|issue|passwd)/,
    ),
  },
  {
    id: 'contactsInternet',
    level: 'low',
    techniques: ['T1071'],
    match: publicPeer,
  },
];

const ORDER: BehaviorLevel[] = ['high', 'medium', 'low'];

/**
 * Os comportamentos que os eventos provam, do mais grave ao mais leve. Os eventos sao so os dos
 * processos da amostra, em ordem de tempo.
 */
export function behaviorsOf(events: BehaviorEvent[], offsetMs = 0): Behavior[] {
  const ctx: Context = {
    written: new Set(),
    own: new Set(),
    hashes: new Map(),
    // Antes de tudo: o Sysmon as vezes registra a consulta depois da conexao.
    resolved: new Set(
      events
        .flatMap((e) =>
          e.eventId === 22
            ? ((e.data.QueryResults ?? '').match(/[0-9a-f:.]*[.:][0-9a-f:.]+/gi) ?? [])
            : [],
        )
        .map((ip) => ip.replace(/^::ffff:/i, '')),
    ),
  };
  const found = new Map<Rule, { keys: Set<string>; evidence: BehaviorEvidence[] }>();
  for (const e of events) {
    for (const rule of BEHAVIOR_RULES) {
      const text = rule.match(e, ctx);
      if (!text) continue;
      const acc = found.get(rule) ?? { keys: new Set<string>(), evidence: [] };
      found.set(rule, acc);
      const key = rule.key?.(e, text) ?? text.toLowerCase();
      if (acc.keys.has(key)) continue;
      acc.keys.add(key);
      if (acc.evidence.length >= EVIDENCE_MAX) continue;
      const pid = Number(e.data.ProcessId ?? e.data.SourceProcessId);
      acc.evidence.push({
        time: apiTime(e.time, offsetMs),
        image: e.image,
        pid: Number.isInteger(pid) ? pid : null,
        text: text.slice(0, TEXT_MAX),
      });
    }
    // Depois das regras: o proprio evento nao conta como "ja gravado".
    if (e.eventId === 11 && e.data.TargetFilename) {
      ctx.written.add(e.data.TargetFilename.toLowerCase());
    }
    // Programas do Windows abertos pela amostra (cmd, powershell) nao sao ela.
    if (e.eventId === 1 && e.data.Image && !/^[A-Z]:\\Windows\\/i.test(e.data.Image)) {
      ctx.own.add(e.data.Image.toLowerCase());
      const sha = sha256Of(e);
      if (sha && !ctx.hashes.has(sha)) ctx.hashes.set(sha, e.data.Image.toLowerCase());
    }
  }
  return BEHAVIOR_RULES.flatMap((rule) => {
    const acc = found.get(rule);
    return acc && acc.keys.size >= (rule.min ?? 1)
      ? [
          {
            id: rule.id,
            level: rule.level,
            techniques: rule.techniques,
            count: acc.keys.size,
            evidence: acc.evidence,
          },
        ]
      : [];
  }).sort((a, b) => ORDER.indexOf(a.level) - ORDER.indexOf(b.level));
}

/** Os tipos de evento que alguma regra le (os outros nem saem do banco). */
const EVENT_IDS = [1, 3, 8, 10, 11, 13, 15, 19, 20, 21, 22, 23, 25, 26];

/** Os comportamentos da amostra numa execucao. */
export async function sessionBehaviors(sessionId: string, tree: SampleTree): Promise<Behavior[]> {
  const network = networkBehaviors(
    await networkEvents(sessionId, { kinds: ['http', 'mail', 'ftp', 'raw'], take: 5000 }),
    await networkOwners(sessionId, tree),
  );
  const scripts = scriptBehaviors(await scriptViews(sessionId, tree));
  const calls = callBehaviors(await sessionCalls(sessionId), await sysmonOffset(sessionId));
  if (!tree.size) return byLevel([...network, ...calls]);
  const [rows, offsetMs] = await Promise.all([
    prisma.sandboxSysmonEvent.findMany({
      where: { sessionId, eventId: { in: EVENT_IDS }, ...tree.where() },
      orderBy: [{ time: 'asc' }, { recordId: 'asc' }],
      select: { eventId: true, time: true, image: true, data: true },
    }),
    sysmonOffset(sessionId),
  ]);
  return byLevel([
    ...behaviorsOf(
      rows.map((r) => ({ ...r, data: r.data as BehaviorEvent['data'] })),
      offsetMs,
    ),
    ...network,
    ...scripts,
    ...calls,
  ]);
}

const byLevel = (list: Behavior[]) =>
  list.sort((a, b) => ORDER.indexOf(a.level) - ORDER.indexOf(b.level));

/** Sobre os scripts como rodaram (lib/sandbox-scripts.ts), ja sem a ofuscacao. */
export const SCRIPT_RULES: {
  id: string;
  level: BehaviorLevel;
  techniques: string[];
  kind: ScriptFinding['kind'];
}[] = [
  { id: 'scriptEvades', level: 'high', techniques: ['T1685'], kind: 'evasion' },
  { id: 'scriptDownloads', level: 'high', techniques: ['T1059', 'T1105'], kind: 'download' },
];

export function scriptBehaviors(scripts: ScriptView[]): Behavior[] {
  return SCRIPT_RULES.flatMap(({ kind, ...rule }) => {
    const hits = scripts.filter(
      (s) => s.sample && s.analysis?.findings.some((f) => f.kind === kind),
    );
    if (!hits.length) return [];
    return [
      {
        ...rule,
        count: hits.length,
        evidence: hits.slice(0, EVIDENCE_MAX).map((s) => ({
          time: s.time,
          image: s.image,
          pid: s.pid,
          text: (
            s
              .analysis!.findings.filter((f) => f.kind === kind)
              .map((f) => f.name)
              .join(', ') +
            ': ' +
            (s.text ?? '').replace(/\s+/g, ' ').trim()
          ).slice(0, TEXT_MAX),
        })),
      },
    ];
  });
}

interface CallRule {
  id: string;
  level: BehaviorLevel;
  techniques: string[];
  match: (c: StoredCall) => string | null | undefined | false;
}
export interface StoredCall {
  api: string;
  args: ApiArg[];
  pid: number;
  image: string | null;
  fromMemory: boolean;
  count: number;
  time: Date;
}
const words = (c: StoredCall) => c.args.filter((a) => typeof a === 'string').join(' ');
const opens = (re: RegExp) => (c: StoredCall) =>
  /^(?:CreateFile|CopyFile|FindFirstFile|GetFileAttributes)/.test(c.api) &&
  re.test(words(c)) &&
  words(c);

const opensKey = (re: RegExp) => (c: StoredCall) =>
  /^RegOpenKeyEx/.test(c.api) && re.test(String(c.args[1] ?? '')) && String(c.args[1]);
/** Chamada de um programa que nao e do Windows: o PowerShell le isso tudo por conta propria. */
const byProgram = (c: StoredCall) => !/^[A-Z]:\\Windows\\/i.test(c.image ?? '');
const MUTEXES: [RegExp, string][] = [
  [/^Rmc-[A-Z0-9]{6}$/, 'Remcos'],
  [/^AsyncMutex_/, 'AsyncRAT'],
  [/^DcRatMutex_/, 'DcRat'],
  [/^(?:Global\\)?QSR_MUTEX_/, 'Quasar'],
  [/^(?:Global\\)?MsWinZonesCacheCounterMutexA/, 'WannaCry'],
];

/** Sobre as chamadas de API da amostra (lib/api-monitor.ts): o que o Sysmon nao registra. */
/** Android: consulta a dados do aparelho, e telas que o aplicativo abre. */
const queries = (c: StoredCall, uri: RegExp) =>
  c.api === 'ContentResolver.query' && uri.test(words(c)) && words(c);
const launches = (c: StoredCall, action: RegExp) =>
  c.api === 'Activity.startActivity' && action.test(words(c));

export const CALL_RULES: CallRule[] = [
  {
    id: 'readsBrowser',
    level: 'high',
    techniques: ['T1555.003'],
    match: (c) =>
      opens(
        /\\(?:Login Data|Web Data|Cookies|Local State|logins\.json|key4\.db|cookies\.sqlite)\b/i,
      )(c),
  },
  {
    id: 'readsWallet',
    level: 'high',
    techniques: ['T1555'],
    match: opens(
      /wallet\.dat|\\(?:Exodus|Electrum|Ethereum|Atomic|Coinomi|MetaMask|Ledger Live)\\|nkbihfbeogaeaoehlefnkodbefgpgknn/i,
    ),
  },
  {
    // O que os ladroes de dados levam alem do navegador.
    id: 'readsSecrets',
    level: 'high',
    techniques: ['T1552.001'],
    match: opens(
      /\\(?:FileZilla\\(?:recentservers|sitemanager)\.xml|WinSCP\.ini|Thunderbird\\Profiles|Telegram Desktop\\tdata|discord\w*\\Local Storage|Steam\\config|\.ssh\\id_|\.aws\\credentials|\.azure\\|OpenVPN\\config|NordVPN|\.purple\\accounts\.xml)/i,
    ),
  },
  {
    id: 'readsMailProfiles',
    level: 'high',
    techniques: ['T1114.001'],
    match: (c) => opensKey(/\\Outlook\\Profiles|\\Windows Messaging Subsystem\\Profiles/i)(c),
  },
  {
    id: 'listsSoftware',
    level: 'low',
    techniques: ['T1518'],
    match: (c) => byProgram(c) && opensKey(/\\CurrentVersion\\Uninstall(?:\\|$)/i)(c),
  },
  {
    id: 'readsMachineId',
    level: 'low',
    techniques: ['T1082'],
    match: (c) =>
      byProgram(c) &&
      /^RegQueryValueEx/.test(c.api) &&
      /^(?:MachineGuid|SystemBiosVersion|SystemManufacturer|SystemProductName|ProcessorNameString|InstallDate|DigitalProductId|ProductId)$/i.test(
        words(c),
      ) &&
      words(c),
  },
  {
    // Nomes que so um malware conhecido usa, e que ele traz de fabrica.
    id: 'knownMutex',
    level: 'high',
    techniques: [],
    match: (c) => {
      if (!/Mutex/.test(c.api)) return null;
      const name = words(c);
      const family = MUTEXES.find(([re]) => re.test(name))?.[1];
      return family && `${family}: ${name}`;
    },
  },
  {
    id: 'unprotectsData',
    level: 'high',
    techniques: ['T1555.004'],
    match: (c) => c.api === 'CryptUnprotectData' && c.api,
  },
  {
    // WH_KEYBOARD (2) e WH_KEYBOARD_LL (13), ou a consulta tecla a tecla, em laco.
    id: 'keylogger',
    level: 'high',
    techniques: ['T1056.001'],
    match: (c) =>
      ((/^SetWindowsHookEx/.test(c.api) && (c.args[0] === 2 || c.args[0] === 13)) ||
        (c.api === 'GetAsyncKeyState' && c.count > 100)) &&
      `${c.api} (${c.count})`,
  },
  {
    id: 'clipboard',
    level: 'medium',
    techniques: ['T1115'],
    match: (c) => /ClipboardData$|^ClipboardManager\./.test(c.api) && c.api,
  },
  {
    id: 'screenshot',
    level: 'medium',
    techniques: ['T1113'],
    match: (c) =>
      c.api === 'BitBlt' &&
      Number(c.args[0]) >= 640 &&
      Number(c.args[1]) >= 480 &&
      `${c.args[0]}x${c.args[1]}`,
  },
  {
    id: 'checksVm',
    level: 'medium',
    techniques: ['T1497.001'],
    match: (c) =>
      c.api === 'GetSystemFirmwareTable'
        ? c.api
        : /vbox|virtualbox|vmware|vmtools|qemu|xen(?:vbd|bus)|parallels|sbiedll|wine_get|sandboxie/i.test(
            words(c),
          ) && `${c.api}: ${words(c)}`,
  },
  {
    id: 'checksDebugger',
    level: 'low',
    techniques: ['T1622'],
    match: (c) =>
      /^(?:IsDebuggerPresent|CheckRemoteDebuggerPresent|NtQueryInformationProcess)$/.test(c.api) &&
      c.api,
  },
  {
    id: 'checksLanguage',
    level: 'medium',
    techniques: ['T1614.001'],
    match: (c) =>
      /^(?:GetKeyboardLayoutList|GetUserDefaultUILanguage|GetSystemDefaultLangID)$/.test(c.api) &&
      c.api,
  },
  // ---- Android (androidmon/hooks.js)
  {
    id: 'smsSend',
    level: 'high',
    techniques: [],
    match: (c) => /^SmsManager\.send/.test(c.api) && words(c),
  },
  {
    id: 'smsRead',
    level: 'high',
    techniques: ['T1005'],
    match: (c) => queries(c, /^content:\/\/(?:sms|mms)/),
  },
  {
    id: 'contactsRead',
    level: 'medium',
    techniques: ['T1005'],
    match: (c) => queries(c, /^content:\/\/(?:com\.android\.contacts|contacts|call_log)/),
  },
  {
    // Uma tela falsa por cima do banco.
    id: 'overlay',
    level: 'high',
    techniques: ['T1056.002'],
    match: (c) => c.api === 'WindowManager.addView' && `${c.api} ${words(c)}`,
  },
  {
    id: 'accessibility',
    level: 'high',
    techniques: ['T1056'],
    match: (c) =>
      (/^Accessibility/.test(c.api) || launches(c, /ACCESSIBILITY/)) &&
      `${c.api} ${words(c)}`.trim(),
  },
  {
    id: 'deviceAdmin',
    level: 'high',
    techniques: [],
    match: (c) =>
      (/^DevicePolicyManager\./.test(c.api) || launches(c, /DEVICE_ADMIN/)) &&
      `${c.api} ${words(c)}`.trim(),
  },
  {
    // 2: COMPONENT_ENABLED_STATE_DISABLED.
    id: 'hidesIcon',
    level: 'high',
    techniques: ['T1564'],
    match: (c) =>
      c.api === 'PackageManager.setComponentEnabledSetting' && c.args[1] === 2 && words(c),
  },
  {
    id: 'loadsDex',
    level: 'high',
    techniques: ['T1620'],
    match: (c) => /DexClassLoader\./.test(c.api) && `${c.api} ${words(c)}`.trim(),
  },
  {
    id: 'installsApp',
    level: 'high',
    techniques: [],
    match: (c) =>
      (c.api === 'PackageInstaller.commit' ||
        launches(c, /INSTALL_PACKAGE|package-archive|MANAGE_UNKNOWN/)) &&
      `${c.api} ${words(c)}`.trim(),
  },
  {
    id: 'spiesCamera',
    level: 'high',
    techniques: ['T1123', 'T1125'],
    match: (c) => /^(?:Camera|CameraManager|MediaRecorder|AudioRecord)\./.test(c.api) && c.api,
  },
  {
    id: 'readsNotifications',
    level: 'high',
    techniques: ['T1005'],
    match: (c) =>
      (/^NotificationListener\./.test(c.api) || launches(c, /NOTIFICATION_LISTENER/)) && c.api,
  },
  {
    id: 'tracksLocation',
    level: 'medium',
    techniques: ['T1614'],
    match: (c) => /^LocationManager\./.test(c.api) && c.api,
  },
  {
    id: 'readsDeviceId',
    level: 'low',
    techniques: ['T1082'],
    match: (c) =>
      (/^TelephonyManager\./.test(c.api) ||
        (c.api === 'SecureSettings.getString' && /android_id/.test(words(c)))) &&
      `${c.api} ${words(c)}`.trim(),
  },
  {
    id: 'checksRoot',
    level: 'low',
    techniques: ['T1497.001'],
    match: (c) => c.api === 'File.exists' && words(c),
  },
  {
    id: 'memoryCode',
    level: 'high',
    techniques: ['T1620'],
    match: (c) => c.fromMemory && `${c.api} ${words(c)}`.trim(),
  },
];

export function callBehaviors(calls: StoredCall[], offsetMs = 0): Behavior[] {
  return CALL_RULES.flatMap((rule) => {
    const texts = new Map<string, StoredCall>();
    for (const c of calls) {
      const text = rule.match(c);
      if (text && !texts.has(text)) texts.set(text, c);
    }
    if (!texts.size) return [];
    return [
      {
        id: rule.id,
        level: rule.level,
        techniques: rule.techniques,
        count: texts.size,
        evidence: [...texts].slice(0, EVIDENCE_MAX).map(([text, c]) => ({
          time: apiTime(c.time, offsetMs),
          image: c.image,
          pid: c.pid,
          text: text.slice(0, TEXT_MAX),
        })),
      },
    ];
  });
}

const sessionCalls = async (sessionId: string): Promise<StoredCall[]> =>
  (await prisma.sandboxApiCall.findMany({ where: { sessionId }, orderBy: { time: 'asc' } })).map(
    (c) => ({ ...c, args: c.args as ApiArg[] }),
  );

interface NetworkRule {
  id: string;
  level: BehaviorLevel;
  techniques: string[];
  /** So conta se o Sysmon liga a conexao a amostra: o proprio Windows tambem faz isso. */
  ownedOnly?: boolean;
  match: (e: NetworkEvent) => string | null | undefined | false;
}

const WEBHOOK =
  /^https?:\/\/(?:api\.telegram\.org\/bot[^/]+\/|(?:[\w-]+\.)?discord(?:app)?\.com\/api\/webhooks\/|hooks\.slack\.com\/)/i;
const CODE_URL = /\.(exe|dll|scr|ps1|vbs|hta|bat|cmd|msi|jar|sct)(?:$|\?)/i;

/** Sobre as conversas que o gateway da rede registrou, com o TLS aberto. */
export const NETWORK_RULES: NetworkRule[] = [
  {
    id: 'mailExfil',
    level: 'high',
    techniques: ['T1048.003'],
    match: (e) =>
      e.kind === 'mail' &&
      `${e.data.from || e.data.user || '?'} → ${e.data.to?.join(', ') || '?'} (${e.host ?? e.dst}:${e.dstPort})`,
  },
  {
    id: 'ftpUpload',
    level: 'high',
    techniques: ['T1048.003'],
    match: (e) =>
      e.kind === 'ftp' &&
      e.data.method !== 'LOGIN' &&
      e.data.method !== 'RETR' &&
      `${e.data.user ?? '?'}@${e.host ?? e.dst}${e.data.path ?? ''}`,
  },
  {
    id: 'webhookExfil',
    level: 'high',
    techniques: ['T1567'],
    match: (e) => e.kind === 'http' && WEBHOOK.test(e.data.url ?? '') && e.data.url,
  },
  {
    id: 'fetchesCode',
    level: 'high',
    techniques: ['T1105'],
    ownedOnly: true,
    match: (e) =>
      e.kind === 'http' &&
      e.data.method === 'GET' &&
      (e.data.response?.saved || CODE_URL.test(e.data.url ?? '')) &&
      e.data.url,
  },
  {
    id: 'postsData',
    level: 'medium',
    techniques: ['T1071.001'],
    ownedOnly: true,
    match: (e) =>
      e.kind === 'http' &&
      (e.data.method === 'POST' || e.data.method === 'PUT') &&
      !WEBHOOK.test(e.data.url ?? '') &&
      `${e.data.method} ${e.data.url}`,
  },
  {
    id: 'rawChannel',
    level: 'medium',
    techniques: ['T1095'],
    ownedOnly: true,
    match: (e) =>
      e.kind === 'raw' &&
      (e.data.request?.size ?? 0) > 0 &&
      `${e.host ?? e.dst}:${e.dstPort}${e.tls ? ' (TLS)' : ''}`,
  },
];

export function networkBehaviors(events: NetworkEvent[], owners: NetworkOwners): Behavior[] {
  return byLevel(
    NETWORK_RULES.flatMap((rule) => {
      const keys = new Set<string>();
      const evidence: BehaviorEvidence[] = [];
      for (const e of events) {
        const text = rule.match(e);
        if (!text) continue;
        const by = eventOwners(e, owners);
        const own = by.find((o) => o.sample);
        // Com dono conhecido e que nao e a amostra, e do Windows ou do template.
        if (!own && (rule.ownedOnly || by.length)) continue;
        if (keys.has(text)) continue;
        keys.add(text);
        if (evidence.length < EVIDENCE_MAX) {
          evidence.push({
            time: e.time.toISOString(),
            image: own?.image ?? null,
            pid: null,
            text: text.slice(0, TEXT_MAX),
          });
        }
      }
      return keys.size
        ? [
            {
              id: rule.id,
              level: rule.level,
              techniques: rule.techniques,
              count: keys.size,
              evidence,
            },
          ]
        : [];
    }),
  );
}

export interface MatrixTechnique {
  id: string;
  /** Comportamentos (id) e regras Sigma (titulo) que a apontaram. */
  behaviors: string[];
  sigma: string[];
}

/** As tecnicas do ATT&CK da execucao: dos comportamentos e das deteccoes Sigma da amostra. */
export function attackMatrix(
  behaviors: Behavior[],
  sigma: { title: string; techniques: string[] }[],
): MatrixTechnique[] {
  const ids = [...behaviors, ...sigma].flatMap((x) => x.techniques);
  return normalizeTechniques(ids).map((id) => ({
    id,
    behaviors: behaviors.filter((b) => b.techniques.includes(id)).map((b) => b.id),
    sigma: [
      ...new Set(
        sigma.filter((h) => h.techniques.some((x) => x.toUpperCase() === id)).map((h) => h.title),
      ),
    ],
  }));
}

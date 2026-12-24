import { define, type Pairs } from './core';

/**
 * Comportamentos da amostra no sandbox (apps/api/src/lib/behavior.ts): uma frase por `id`, no
 * presente e sem jargao. O teste tests/unit/behavior.test.ts da API reprova um id sem frase.
 */
export const messages = {
  officeRuns: [
    'O documento abre programas do Windows que executam código',
    'The document opens Windows programs that run code',
  ],
  disablesUpdates: ['Desliga as atualizações do Windows', 'Turns off Windows updates'],
  editsHosts: [
    'Altera o arquivo hosts, para desviar ou bloquear sites',
    'Changes the hosts file, to redirect or block sites',
  ],
  wifiPasswords: ['Lê as senhas das redes Wi-Fi', 'Reads the Wi-Fi passwords'],
  appInitDll: ['Faz uma DLL carregar em todos os programas', 'Makes a DLL load into every program'],
  browserExtension: [
    'Instala uma extensão no navegador por fora da loja',
    'Installs a browser extension outside the store',
  ],
  hiddenPowershell: [
    'Roda o PowerShell com a janela escondida',
    'Runs PowerShell with its window hidden',
  ],
  decodesFile: ['Decodifica um arquivo com o certutil', 'Decodes a file with certutil'],
  compilesCode: ['Compila código na própria máquina', 'Compiles code on the machine itself'],
  runsCopy: ['Roda uma cópia de si em outra pasta', 'Runs a copy of itself from another folder'],
  hidesFiles: ['Esconde arquivos com o attrib', 'Hides files with attrib'],
  changesPermissions: [
    'Muda o dono ou as permissões de arquivos',
    'Changes the owner or the permissions of files',
  ],
  hidesInStream: [
    'Esconde dados num fluxo alternativo de um arquivo',
    'Hides data in an alternate stream of a file',
  ],
  scansNetwork: ['Varre a rede atrás de outras máquinas', 'Scans the network for other machines'],
  directIp: [
    'Conecta direto a um endereço IP, sem consultar um nome',
    'Connects straight to an IP address, without looking up a name',
  ],
  readsSecrets: [
    'Lê senhas e sessões guardadas por outros programas',
    'Reads passwords and sessions saved by other programs',
  ],
  readsMailProfiles: ['Lê as contas do Outlook', 'Reads the Outlook accounts'],
  listsSoftware: ['Lista os programas instalados', 'Lists the installed programs'],
  readsMachineId: ['Lê a identificação da máquina', 'Reads what identifies the machine'],
  knownMutex: [
    'Usa um mutex próprio de um malware conhecido',
    'Uses a mutex that belongs to a known malware',
  ],
  deleteBackups: [
    'Apaga as cópias de segurança do Windows ou impede a recuperação do sistema',
    'Deletes Windows backups or blocks system recovery',
  ],
  massEncrypt: [
    'Regrava muitos documentos com outra extensão, como um ransomware',
    'Rewrites many documents with another extension, like ransomware',
  ],
  ransomNote: [
    'Deixa um arquivo com cara de pedido de resgate',
    'Leaves what looks like a ransom note',
  ],
  changeWallpaper: ['Troca o papel de parede', 'Changes the desktop wallpaper'],
  stopServices: ['Para serviços ou encerra programas', 'Stops services or kills programs'],
  disableDefender: [
    'Desliga o antivírus do Windows ou cria exceções nele',
    'Turns off the Windows antivirus or adds exclusions to it',
  ],
  changeFirewall: ['Altera o firewall do Windows', 'Changes the Windows firewall'],
  clearLogs: ['Apaga os registros de eventos do Windows', 'Clears the Windows event logs'],
  bypassUac: [
    'Tenta ganhar privilégio de administrador sem pedir ao usuário',
    'Tries to gain administrator rights without asking the user',
  ],
  rootCertificate: [
    'Instala um certificado raiz, o que permite interceptar conexões seguras',
    'Installs a root certificate, which allows intercepting secure connections',
  ],
  readLsass: [
    'Lê a memória do LSASS, onde ficam as senhas de quem está logado',
    'Reads LSASS memory, which holds the passwords of logged-on users',
  ],
  dumpSam: ['Copia o banco de senhas do Windows', 'Copies the Windows password database'],
  browserCredentials: [
    'Copia ou acessa as senhas e cookies salvos no navegador',
    'Copies or accesses passwords and cookies saved in the browser',
  ],
  injectThread: [
    'Injeta código em outro processo, para agir disfarçada',
    'Injects code into another process to act in disguise',
  ],
  tamperProcess: [
    'Troca o conteúdo de um processo na memória',
    'Replaces the contents of a process in memory',
  ],
  autorun: ['Passa a iniciar junto com o Windows', 'Sets itself to start with Windows'],
  winlogon: ['Altera o que roda no logon do Windows', 'Changes what runs at Windows logon'],
  scheduledTask: ['Cria uma tarefa agendada', 'Creates a scheduled task'],
  createService: ['Cria ou altera um serviço do Windows', 'Creates or changes a Windows service'],
  wmiSubscription: [
    'Usa o WMI para voltar a rodar quando algo acontece',
    'Uses WMI to run again when something happens',
  ],
  hijackDebugger: [
    'Faz outro programa rodar no lugar do que o usuário abriu',
    'Makes another program run in place of the one the user opened',
  ],
  createUser: ['Cria um usuário ou o põe num grupo', 'Creates a user or adds one to a group'],
  obfuscatedPowershell: [
    'Roda PowerShell com o comando escondido',
    'Runs PowerShell with a hidden command',
  ],
  downloadTool: ['Baixa arquivos pela linha de comando', 'Downloads files from the command line'],
  windowsProxy: [
    'Usa um programa legítimo do Windows para rodar o próprio código',
    'Uses a legitimate Windows program to run its own code',
  ],
  runDropped: ['Roda um programa que ela mesma gravou', 'Runs a program it wrote itself'],
  dropExecutable: ['Grava programas ou scripts no disco', 'Writes programs or scripts to disk'],
  fakeSystemFile: [
    'Usa o nome de um arquivo do Windows fora da pasta dele',
    'Uses the name of a Windows file outside its folder',
  ],
  deleteItself: ['Apaga o próprio arquivo', 'Deletes its own file'],
  loadDriver: ['Grava um driver no disco', 'Writes a driver to disk'],
  delayExecution: [
    'Espera antes de agir, o que atrasa a análise',
    'Waits before acting, which delays analysis',
  ],
  recon: [
    'Levanta informações do computador, do usuário e da rede',
    'Gathers information about the computer, user and network',
  ],
  securityProducts: [
    'Procura saber qual antivírus está instalado',
    'Checks which antivirus is installed',
  ],
  externalIp: ['Descobre o IP público da vítima', "Finds out the victim's public IP"],
  tor: ['Usa a rede Tor', 'Uses the Tor network'],
  publicService: [
    'Fala com um serviço público muito usado por malware',
    'Talks to a public service often used by malware',
  ],
  dynamicDns: ['Procura um endereço de DNS dinâmico', 'Looks up a dynamic DNS address'],
  cryptoMiner: ['Minera criptomoeda', 'Mines cryptocurrency'],
  oddPort: ['Conecta numa porta incomum', 'Connects to an unusual port'],
  contactsInternet: ['Conecta num endereço da internet', 'Connects to an internet address'],
  readsBrowser: [
    'Lê as senhas e os cookies do navegador',
    "Reads the browser's passwords and cookies",
  ],
  readsWallet: ['Procura carteiras de criptomoeda', 'Looks for cryptocurrency wallets'],
  unprotectsData: ['Decifra senhas guardadas pelo Windows', 'Decrypts passwords stored by Windows'],
  keylogger: ['Registra o que é digitado', 'Records what is typed'],
  clipboard: ['Lê ou troca a área de transferência', 'Reads or replaces the clipboard'],
  screenshot: ['Captura a tela', 'Captures the screen'],
  checksVm: ['Procura sinais de máquina virtual', 'Looks for signs of a virtual machine'],
  checksDebugger: ['Verifica se está sendo depurado', 'Checks whether it is being debugged'],
  checksLanguage: [
    'Verifica o idioma do computador, talvez para poupar um país',
    "Checks the computer's language, maybe to spare a country",
  ],
  memoryCode: ['Executa código que só existe na memória', 'Runs code that exists only in memory'],
  smsSend: ['Envia SMS', 'Sends SMS messages'],
  smsRead: ['Lê as mensagens SMS', 'Reads SMS messages'],
  contactsRead: ['Lê os contatos ou as chamadas', 'Reads contacts or the call log'],
  overlay: ['Abre uma tela por cima dos outros aplicativos', 'Draws a screen over other apps'],
  accessibility: [
    'Usa o serviço de acessibilidade para ler ou controlar a tela',
    'Uses the accessibility service to read or control the screen',
  ],
  deviceAdmin: ['Quer ser administrador do aparelho', 'Asks to be a device administrator'],
  hidesIcon: ['Esconde o próprio ícone', 'Hides its own icon'],
  loadsDex: ['Carrega código de fora do aplicativo', 'Loads code from outside the app'],
  installsApp: ['Instala outro aplicativo', 'Installs another app'],
  spiesCamera: ['Usa a câmera ou o microfone', 'Uses the camera or the microphone'],
  readsNotifications: ['Lê as notificações', 'Reads notifications'],
  tracksLocation: ['Consulta a localização', 'Checks the location'],
  readsDeviceId: ['Identifica o aparelho', 'Identifies the device'],
  checksRoot: [
    'Verifica se o aparelho tem root ou é emulado',
    'Checks whether the device is rooted or emulated',
  ],
  linuxCron: ['Agenda a própria execução no cron', 'Schedules its own run in cron'],
  linuxService: [
    'Cria um serviço que inicia com o Linux',
    'Creates a service that starts with Linux',
  ],
  linuxShellStartup: [
    'Roda a cada vez que alguém abre um terminal',
    'Runs every time someone opens a terminal',
  ],
  sshKeys: [
    'Mexe nas chaves SSH, para entrar sem senha',
    'Touches the SSH keys, to log in without a password',
  ],
  ldPreload: [
    'Injeta uma biblioteca em todos os programas (ld.so.preload)',
    'Injects a library into every program (ld.so.preload)',
  ],
  kernelModule: ['Carrega um módulo no kernel do Linux', 'Loads a module into the Linux kernel'],
  reverseShell: [
    'Abre um terminal remoto para o atacante',
    'Opens a remote shell for the attacker',
  ],
  linuxDownload: [
    'Baixa arquivos com curl, wget ou tftp',
    'Downloads files with curl, wget or tftp',
  ],
  linuxPasswords: [
    'Lê as senhas do Linux (/etc/shadow)',
    'Reads the Linux passwords (/etc/shadow)',
  ],
  linuxDefenses: [
    'Desliga o firewall ou outra proteção do Linux',
    'Turns off the firewall or another Linux protection',
  ],
  linuxHistory: ['Apaga o histórico de comandos', 'Erases the command history'],
  linuxImmutable: [
    'Trava arquivos contra alteração (chattr)',
    'Locks files against changes (chattr)',
  ],
  linuxKills: ['Derruba vários outros processos', 'Kills several other processes'],
  linuxHidden: ['Grava arquivos ocultos', 'Writes hidden files'],
  linuxRecon: ['Levanta informações do servidor', 'Gathers information about the server'],
  scriptEvades: [
    'Tenta escapar do antivírus dentro de um script',
    'Tries to evade the antivirus from inside a script',
  ],
  scriptDownloads: [
    'Baixa conteúdo da internet por script',
    'Downloads content from the internet by script',
  ],
  mailExfil: ['Envia dados por e-mail', 'Sends data by e-mail'],
  ftpUpload: ['Envia arquivos por FTP', 'Uploads files over FTP'],
  webhookExfil: [
    'Envia dados pelo Telegram, Discord ou Slack',
    'Sends data through Telegram, Discord or Slack',
  ],
  fetchesCode: ['Baixa outro programa ou script', 'Downloads another program or script'],
  postsData: ['Envia dados a um servidor por HTTP', 'Sends data to a server over HTTP'],
  rawChannel: [
    'Fala com um servidor num protocolo próprio',
    'Talks to a server in a protocol of its own',
  ],
} as const satisfies Pairs;

export type BehaviorId = keyof typeof messages;
export const behaviorText = define(messages);
/** A frase do comportamento; um id que o front ainda nao conhece aparece como veio. */
export const behaviorLabel = (id: string): string =>
  id in messages ? behaviorText(id as BehaviorId) : id;

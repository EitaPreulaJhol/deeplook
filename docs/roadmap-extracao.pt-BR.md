# Mais informação do executável: o que falta frente ao ANY.run e ao Triage

Levantamento das fontes de informação que o ANY.run e o Triage (Recorded Future) mostram num
relatório e que o DeepLook ainda não extrai, com o caminho de implementação **dentro da arquitetura
atual** (template Windows + `qemu-guest-agent`, runner QEMU, serviços `extract`/`suricata`, API).

## Ponto de partida: o que já existe

O estático já cobre mais do que os dois serviços (PE completo, capa/FLOSS, Ghidra, YARA, CAPE,
ILSpy/CFR/pycdc, Speakeasy, unpack). A lacuna está quase toda no **dinâmico**:

| Recurso do ANY.run / Triage | DeepLook hoje |
|---|---|
| Árvore de processos, rede, DNS, arquivos, registro | ✅ Sysmon (1, 3, 11, 12-14, 22) + Sigma |
| Alertas de rede, pcap | ✅ filter-dump + Suricata (alert, dns, http, tls) |
| Dump de processo e config da família | ✅ MiniDump via QGA + `extract` (malfind-like, CAPE) |
| Screenshots | ✅ |
| **Arquivos dropados (download)** | ❌ só o evento 11, o arquivo em si fica na VM |
| **Mutexes / handles** | ✅ stream de handles do minidump (item 1.1) |
| **Script desofuscado em execução** (PowerShell 4104, AMSI) | ❌ |
| **Internet simulada** (DNS/HTTP respondendo) | ❌ sem egress a amostra não acha o C2 e costuma sair |
| **HTTPS descriptografado / URLs completas** | ❌ |
| **JA3/JA4, arquivos baixados extraídos do pcap** | ❌ |
| **Interação humana** (mouse, clicar em "Habilitar conteúdo") | ❌ |
| **Assinaturas comportamentais nomeadas** ("rouba credenciais de navegador") | parcial (Sigma) |
| **Memória da VM inteira** (rootkit, processos ocultos, injeção em qualquer processo) | ❌ só processos da amostra |
| **Dump disparado por evento** (injeção, fim do processo) | ❌ só por tempo ou botão |

## Prioridade 1 — ganho alto, esforço baixo (template + leitura via QGA)

### 1.1 Mutexes e handles a partir do minidump que já existe ✅ feito

Implementado: `extract/memdump.py` lê o stream, `lib/mutex.ts` separa os mutexes do Windows,
o pivô `MUTEX` liga amostras na aba Relacionadas e o bloco de memória mostra os objetos. Falta
levar o mutex para os IOCs do relatório (pede um tipo novo em `IocKind`).

`sandbox-memdump.ts` chama `MiniDumpWriteDump` com `0x1826`, que inclui `MiniDumpWithHandleData`
(0x4). O `extract/memdump.py` lê regiões e PEs, mas ignora o `HandleDataStream` (stream 12).

- **Fazer:** ler o stream de handles no `extract` (o `minidump` do Python já tem o parser), devolver
  `Mutant`, `Event`, `Section`, `File`, `Key` e `ALPC Port` com nome.
- **Uso:** mutex é o IOC de família mais estável (ANY.run e Triage listam). Vai para IOCs sugeridos,
  Related (mesmo mutex em amostras diferentes) e para as regras de triagem.
- **Esforço:** pequeno, sem mudar o guest.

### 1.2 Arquivos dropados

Hoje o evento 11 diz o caminho, mas o arquivo some com o overlay.

- **Coleta:** na última coleta (e antes do memdump), para cada `TargetFilename` dos eventos 11, 15 e
  29 de processos da amostra, puxar o arquivo pelo mesmo canal do memdump (`guest-file-open/read` em
  blocos de 768 KB, SHA-256, MinIO). Teto por tamanho/quantidade, ignorar `%TEMP%\*.tmp` vazios.
- **Arquivos apagados:** configurar o Sysmon com `<ArchiveDirectory>` e o evento 23 (FileDelete com
  cópia) para os caminhos de usuário: guarda o stage que a amostra baixa, roda e apaga
  (self-delete, droppers). Hoje a configuração é a do sysmon-modular sem diretório de arquivo.
- **Resultado:** cada executável/script/documento dropado vira **amostra filha** (como os PEs da
  memória) e passa por YARA, capa, CAPE, emulação. É a seção "Dropped files" dos dois serviços.

### 1.3 PowerShell Script Block Logging e AMSI

- **Template (`setup.ps1`):**
  `HKLM\SOFTWARE\Policies\Microsoft\Windows\PowerShell\ScriptBlockLogging\EnableScriptBlockLogging=1`
  e Module Logging (`*`). Sem custo de desempenho relevante e não é sinal de sandbox (empresas usam).
- **Coleta:** um leitor igual ao `sysmon.ts` para `Microsoft-Windows-PowerShell/Operational` evento
  4104, remontando os blocos longos por `ScriptBlockId` + `MessageNumber/MessageTotal`.
- **AMSI:** uma sessão ETW do provedor `Microsoft-Antimalware-Scan-Interface` (logman, nome
  genérico) registra o **buffer já desofuscado** que o PowerShell, JScript/VBScript, VBA de Office e
  o `Assembly.Load` do .NET 4.8 entregam ao antivírus. Validar no template: com o Defender
  desligado pode não haver provedor e o AMSI não registrar o buffer.
- **Uso:** o texto vai para `script-analysis.ts` (que já desofusca e procura LOLBins/URLs) e para as
  regras Sigma `ps_script`/`ps_module`, hoje fora porque só entram as categorias do Sysmon.

### 1.4 Outros canais do Windows com o mesmo leitor

| Canal / evento | O que entrega |
|---|---|
| `System` 7045 | serviço instalado (persistência, driver) |
| `TaskScheduler/Operational` 106, 140, 200 | tarefa agendada criada/alterada/executada |
| `WMI-Activity/Operational` 5861 | assinatura WMI permanente (persistência sem arquivo) |
| `Bits-Client/Operational` 59, 60 | URL que o BITS baixou (bitsadmin, `Start-BitsTransfer`) |
| `Security` 4663 com SACL | leitura de `Login Data`, `Cookies`, `key4.db`, `wallet.dat`, `.ssh`, Telegram `tdata` |

A última dá a assinatura "rouba credenciais de navegadores/carteiras" do ANY.run: no template,
`auditpol /set /subcategory:"File System" /success:enable` e SACL de leitura (`Set-Acl` com
`FileSystemAuditRule`) nas pastas de perfil da persona. Os arquivos-isca precisam existir: a
persona (`persona.env`) pode criar perfis de Chrome/Firefox com dados falsos.

### 1.5 Dump disparado por evento

O Triage despeja memória quando o processo termina e quando há injeção. Com o Sysmon já lido a cada
coleta:

- evento **8** (CreateRemoteThread) ou **10** com `GrantedAccess` de escrita/criação de thread, e
  **25** (process tampering/hollowing): agendar dump do **processo alvo**;
- na coleta final, dump dos processos da amostra ainda vivos antes de fechar o ambiente;
- intervalo de coleta menor (ex.: 15 s) só nos primeiros minutos após o autorun.

Usa os tetos atuais (`SANDBOX_MEMDUMP_MAX_PROCESSES`), só muda o gatilho.

## Prioridade 2 — rede

### 2.1 Internet simulada (sinkhole) quando não há egress

Com `restrict=on` a amostra não resolve nome nenhum e grande parte sai antes de mostrar o C2. ANY.run
e Triage respondem DNS e HTTP mesmo no modo offline (estilo INetSim/FakeNet-NG).

- **Proposta:** um contêiner `sinkhole` na rede interna `sandbox`: `dnsmasq` com `address=/#/<ip>`
  (todo nome resolve), servidor HTTP/HTTPS que registra a requisição e devolve uma resposta neutra
  (ou um PE/arquivo inócuo conforme a extensão pedida), e ouvintes SMTP/FTP/IRC que só registram.
- **Limite técnico:** o user-mode network (slirp) não encaminha UDP por `guestfwd`, e o DNS dele
  usa o resolvedor do runner. Duas saídas: (a) trocar o `-netdev user` por `tap`/`socket` ligado a
  um bridge do runner com o sinkhole como gateway/DNS; (b) manter o slirp com `dns=` apontando
  para um IP que o runner encaminha ao sinkhole. A (a) é mais limpa e também é a base do egress
  controlado já previsto em `docs/qemu.md` §6.
- **Resultado:** URLs, cabeçalhos, user-agent, corpo do POST (o que a amostra exfiltra) aparecem no
  relatório mesmo sem internet. Escolha por ambiente no diálogo: "sem rede", "simulada", "real".

### 2.2 HTTPS legível

Em ordem de custo:

1. **ETW `Microsoft-Windows-WinINet` e `Microsoft-Windows-WebIO`**: registram a URL completa e os
   cabeçalhos **antes** da criptografia para quem usa WinINet/WinHTTP (a maioria dos loaders,
   `Invoke-WebRequest`, .NET `WebClient`). Mesma sessão ETW do AMSI. Não toca na rede.
2. **`SSLKEYLOGFILE`** como variável de sistema no template: Chrome, Edge e Firefox gravam as chaves
   TLS; o Suricata/tshark descriptografa o pcap. Não cobre Schannel.
3. **MITM no sinkhole/egress** com uma CA instalada no `Root` do template: cobre Schannel e .NET.
   Opcional por ambiente, porque amostra com pinning ou que confere a cadeia percebe.

### 2.3 Mais do pcap

- **JA3/JA3S e JA4/JA4S** (Suricata 7: `tls.ja3-fingerprints` e `ja4`) e **HASSH** (SSH). Viram
  pivôs no Related, como imphash: o mesmo cliente TLS do malware aparece em outras amostras.
- **file-store v2** do Suricata: o arquivo baixado por HTTP sai do pcap e vira amostra filha (o
  segundo estágio, mesmo quando a amostra apaga do disco).
- Hoje o `summarize` do `apps/suricata/server.py` só lê `alert`, `dns`, `http` e `tls`; incluir
  `fileinfo`, `smtp`, `ftp` e `anomaly`.

### 2.4 Egress real controlado (opcional)

ANY.run oferece saída por VPN/Tor/proxy residencial. O `egress` já existe para a captura de links;
um caminho equivalente para o sandbox (WireGuard ou Tor num contêiner roteador) permite ver o C2
vivo e o payload real. Precisa de aceite explícito por ambiente e registro no log de auditoria.

## Prioridade 3 — comportamento mais fundo

### 3.1 Interação humana

Muito malware espera clique, movimento de mouse ou rolagem (e documentos esperam "Habilitar
conteúdo").

- **Mouse e teclado pela QMP** (`input-send-event`), no runner: movimentos e cliques aleatórios
  enquanto o autorun espera. Não deixa processo no guest.
- **Clicar em botões:** uma tarefa no logon do usuário (o mesmo mecanismo do autorun) com
  UI Automation clicando em "OK/Sim/Executar/Habilitar conteúdo/Habilitar edição". O Triage faz
  isso; o ANY.run deixa para o analista.
- **Artefatos de uso:** documentos recentes, histórico de navegador, uptime alto antes do autorun,
  completando o que a persona já faz.

### 3.2 Memória da VM inteira + Volatility 3

O dump atual é **de dentro** do guest (`OpenProcess` + `MiniDumpWriteDump`): detectável e limitado
aos processos da amostra.

- **Runner:** expor `dump-guest-memory` da QMP (ELF, sem paging) num endpoint, com teto de tamanho
  e streaming para o MinIO. A VM pausa alguns segundos; o guest não vê nada.
- **`extract` (ou serviço novo `volatility`):** Volatility 3 com `windows.malfind`,
  `windows.netscan` (conexões mesmo sem Sysmon), `windows.handles` (mutexes de todos os processos),
  `windows.psxview` (processos ocultos), `windows.ldrmodules` (DLL desligada da lista),
  `windows.svcscan`, `windows.callbacks`/`ssdt` (rootkit) e `windows.cmdline`. Validar a leitura do
  core ELF do QEMU pela camada ELF do Volatility 3 com o template atual.
- **Custo:** o tamanho da RAM da VM; guardar só o resultado e apagar o dump, salvo pedido.

### 3.3 Rastreio de API sem hook (ETW)

ANY.run e Triage interceptam APIs (hook/driver), o que dá trabalho e é detectável. Um coletor ETW no
template dá boa parte do valor:

- `Microsoft-Windows-DotNETRuntime` (Loader): assemblies carregados **da memória** (o `Assembly.Load`
  dos loaders .NET), com nome e módulo — combinado com o AMSI, dá o payload .NET;
- `Microsoft-Windows-Kernel-Process/-File/-Registry/-Network`: complementa o Sysmon para o que a
  configuração dele filtra;
- `Microsoft-Windows-DNS-Client`: consultas que não passam pelo serviço de cache.

O `.etl` é lido via QGA (`tracerpt` no guest para XML, ou um parser no `extract`). O comentário do
`setup.ps1` já prevê um coletor ETW próprio para esconder o Sysmon; esta seria a mesma peça.

### 3.4 Assinaturas comportamentais nomeadas

O relatório do Triage é uma lista de assinaturas com nota de 1 a 10 ("Checks computer location",
"Drops startup file", "Reads user/profile data of web browsers"). Com as fontes acima, uma camada na
API que combina Sysmon + Sigma + logs do Windows + rede + handles em assinaturas com nome, ATT&CK e
peso no risk score deixa o relatório legível para quem não é analista. As regras Sigma de equipe já
são o formato para isso; faltam os eventos que não são do Sysmon (1.3, 1.4, 2.x).

### 3.5 Outros sistemas

- **Linux:** com guest Linux já suportado (lista de processos via `ps`), `auditd`/eBPF
  (Tracee/Falco) e `strace` do processo da amostra dariam a árvore, rede e arquivos, como o Triage
  faz para ELF.
- **Android:** hoje só estático; dinâmico pediria um emulador x86_64 com Frida, fora do QEMU atual.

## Prioridade 4 — fontes externas (opt-in)

- **Relatório completo do Triage:** a reputação já consulta `overview.json` pelo hash. O
  `report_triage.json` de cada tarefa traz assinaturas, configs extraídas, arquivos dropados,
  rede e mutexes; importar isso como seção "Execução externa (Triage)" custa pouco.
- **Enviar o arquivo** ao Triage (API gratuita), Hybrid Analysis (gratuita, com chave), ANY.run
  (API paga) ou UnpacMe: só com ação explícita do analista, porque **publica a amostra** (o Triage
  público e o Hybrid Analysis mostram o arquivo para terceiros). Registrar no log de auditoria.

## Sequência sugerida

| Ordem | Item | Onde mexe | Esforço |
|---|---|---|---|
| 1 | ~~1.1 mutexes/handles do minidump~~ (feito) | `extract`, API, web | P |
| 2 | 1.3 PowerShell 4104 (+ Sigma `ps_script`) | template, API | P |
| 3 | 1.4 canais extras do Windows | template, API | P |
| 4 | 2.3 JA3/JA4, file-store, mais tipos do eve | `suricata`, API | P |
| 5 | 1.2 arquivos dropados + ArchiveDirectory | template, API | M |
| 6 | 1.5 dump por evento | API | M |
| 7 | 2.2(1) ETW WinINet/WebIO + AMSI + DotNETRuntime | template, API/`extract` | M |
| 8 | 3.1 interação humana | runner, template | M |
| 9 | 2.1 sinkhole / internet simulada | runner (rede), contêiner novo | G |
| 10 | 3.2 memória da VM + Volatility 3 | runner, `extract` | G |
| 11 | 3.4 assinaturas comportamentais | API, web | M |
| 12 | 4 relatório/envio externo | API | P |

P = dias, M = uma a duas semanas, G = mais que isso. Cada item que muda o template precisa de nova
rodada do stealth check (`docs/qemu.md` §9.1) e do Pafish, porque política de auditoria, sessão ETW e
CA extra no `Root` são coisas que um malware pode procurar.

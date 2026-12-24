# Sandbox de análise

O sandbox QEMU/KVM: console, artefatos, Sigma, dumps de memória e endpoints.

[← Voltar ao README](../README.pt-BR.md)

## Sandbox de análise (QEMU/KVM)

Uma amostra vira uma **VM isolada por amostra** no **qemu-runner**: o runner cria um **overlay
qcow2** do template Windows, anexa a amostra como **CD-ROM somente leitura** (uma ISO9660 gerada na
hora), sobe o QEMU/KVM e o analista abre o **console noVNC** numa janela própria. Ao encerrar — ou
quando o prazo vence — a VM e o overlay são destruídos e a ISO é apagada. O runner controla o QEMU
direto e expõe a pequena API de controle usada pelo resto do DeepLook.

```
Analista -> POST /api/entries/:id/sandbox
              │
              ├─ 1. MinIO: baixa a amostra
              ├─ 2. genisoimage: monta uma ISO só com a amostra (label genérico)
              ├─ 3. runner: upload da ISO (streaming multipart)
              ├─ 4. runner: qemu-img cria o overlay do template (backing file qcow2)
              ├─ 5. runner: config (nome/tags + ide2=<iso>,media=cdrom)
              └─ 6. runner: start do QEMU/KVM -> status RUNNING (console liberado)
              └─ 7. guest: copia a amostra para Downloads, ejeta o CD e abre
```

A pilha também faz **captura de rede** sem MikroTik: o `-object filter-dump` do QEMU grava um pcap
por ambiente; a API guarda no MinIO e o Suricata lê com as regras ET Open. Sem o runner QEMU, o
captura opcional RouterOS/TZSP continua usando o MikroTik CHR.

> 📖 Passo a passo completo — requisitos de KVM, build do template (Windows unattended, QGA e
> Sysmon), `.env`, validação, segurança e troubleshooting: **[`docs/qemu.pt-BR.md`](qemu.pt-BR.md)**.

### Por que ISO (e não pasta compartilhada)?

Uma pasta compartilhada (9p/virtio-fs) é visível para o guest e é mais uma interface do host na
superfície de ataque; a amostra também ficaria gravável pelo guest. O DeepLook monta uma ISO9660 de
verdade com o `genisoimage` e a anexa como CD-ROM somente leitura, como um arquivo baixado chegaria.
Um `.exe` renomeado para `.iso` não monta; a ISO precisa ser real.

### Console: como a janela noVNC funciona

O runner implementa `vncproxy`/`vncwebsocket`: sobe o QEMU com um servidor VNC num socket Unix
(nunca TCP), define uma senha efêmera e devolve um ticket. A API faz o proxy do WebSocket no backend
e expõe ao navegador apenas `/api/sandbox/<id>/console/ws`; o ticket nunca chega ao front. O noVNC
busca a senha efêmera em `GET /api/sandbox/:id/console/credentials` no handshake.

**Janela do console:** a aba *Análise* só gerencia o ambiente; o console abre em uma **janela
separada** (`/sandbox/entry/:id/console`, via `window.open`) com a **toolbar de controle da VM**:
estender prazo, capturar tela e descartar ambiente. A janela é reaproveitada pelo nome (clicar de
novo foca a mesma janela) e entra no console sozinha quando a VM sobe. Se o navegador bloquear o
pop-up, o painel avisa como liberar.

**Captura de tela:** o botão "Capturar tela" lê o **canvas do noVNC** no navegador; a API também
serve um `GET /api/sandbox/:id/screenshot` no servidor, pelo `screendump` do QMP, para relatórios e
evidências.

**Cursor:** como numa máquina física, o cursor do sistema fica visível sobre a tela da VM quando ela
não manda um cursor próprio, ou manda um transparente.

### Preparando o template

O template QEMU é um **qcow2 desligado** com Windows, as ferramentas de análise, o driver VirtIO
serial + `qemu-guest-agent` e (recomendado) Sysmon. O repositório tem um construtor unattended:

```bash
WIN_ISO=/caminho/windows.iso VIRTIO_ISO=/caminho/virtio-win.iso \
  ./scripts/qemu-template/build-windows.sh
# resultado: /tmp/winbuild/out/windows.qcow2 e OVMF_VARS.fd
```

Rode o construtor dentro da imagem `qemu-runner` (ver o [guia do QEMU](qemu.pt-BR.md)) para o
template ser instalado com o mesmo QEMU/firmware; copie os dois para `data/qemu/templates/` (o runner
monta `QEMU_DATA_DIR` ali), suba a pilha e valide com `GET /api/sandbox/health`. O script instala o QGA do ISO do VirtIO, configura autologon, instala
o Sysmon e desliga Windows Update/submissão de amostras do Defender. Detalhes e alternativas manuais
em [`docs/qemu.pt-BR.md`](qemu.pt-BR.md).

### Estado atual do stealth e limites

- A imagem do runner compila **QEMU 11.1.4, SeaVGABIOS 1.17.0 e OVMF/EDK2 stable-202508** do fonte.
  O QEMU recebe OEM IDs de ACPI `DELL`/`CBX3` e não expõe `QEMU0002`; o SeaVGABIOS tem strings
  VBE/debug neutras; o OVMF tem PCDs Dell, logo preto e BGRT `DELL`/`CBX3`/`DELL`.
- `QEMU_CPU_FLAGS=-hypervisor,kvm=off` esconde o bit de hypervisor e a folha `KVMKVMKVM` no CPUID.
  O perfil SMBIOS Dell completo combina com o Xeon E5-2667 v4 do host; o MAC usa OUI Dell.
- **O ID PCI da VGA continua `1234:1111`.** Intel/Matrox/NVIDIA foram testados com o header PCI
  da option ROM correspondente e até com instalação nova do Windows; o guest deixou de inicializar
  o display. As strings da option ROM são neutras, mas o ID só muda com driver de display
  customizado ou passthrough de GPU.
- **Timing/exits de KVM ainda são detectáveis.** `rdtsc` em volta de `cpuid` mede ~2.300 ciclos no
  guest (host nativo ~104; `rdtsc` simples ~18-21). `+invtsc`, `-pmu` e `kernel_irqchip=on` não
  mudaram a mediana. Ver [o guia do QEMU](qemu.pt-BR.md#92-baseline-do-pafish-windows-10-ltsc-2021).
- **Baseline do Pafish:** QEMU, Bochs, VirtualBox, VMware, Sandboxie e Wine passam; RDTSC,
  mouse/diálogo (headless) e uptime ficam tracejados. O `al-khaser` fica fora do template de
  análise; rode numa VM de validação separada, pelo console interativo, para um baseline completo.

### Modo mock (desenvolvimento sem QEMU)

### Artefatos do ambiente

Enquanto o ambiente roda, a API guarda a cada `SANDBOX_ARTIFACT_INTERVAL_S` (padrão 60 s; `0`
desliga) um **print da tela** da VM e a **lista de processos**, e faz uma última coleta ao
encerrar. Ficam com a amostra depois que a VM é destruída, para qualquer analista, na aba
**Análise**: as miniaturas com a hora e os **processos que surgiram** desde a primeira listagem,
com o processo pai e a linha de comando (a amostra rodando, o PowerShell que ela abriu).

- **Print:** pelo `screendump` do QMP (PNG) e, se a tela da VM estiver ocupada, pelo próprio console
  VNC: a API faz o que o noVNC faz, pede um quadro da tela e fecha, sem mandar teclado nem mouse, e
  sem derrubar quem está no console. Até `SANDBOX_ARTIFACT_MAX_SHOTS` por ambiente (padrão 60): o
  primeiro e os mais recentes. Vão para o MinIO, entram no backup e saem junto com a amostra ao
  esvaziar a lixeira.
- **Processos:** pelo `qemu-guest-agent`, que o template já exige: no Windows, o
  `Get-CimInstance Win32_Process` (com a linha de comando); no Linux, o `ps`. É o que o próprio
  sistema da VM informa, e um malware pode esconder processos. Sem o agente, ficam só os prints, e
  o motivo aparece na tela.
- **Sysmon (opcional):** num template Windows com o Sysmon instalado (passo no
  [guia do QEMU](qemu.pt-BR.md)), cada coleta lê pelo mesmo
  agente os eventos **novos** do canal `Microsoft-Windows-Sysmon/Operational` (a partir do último
  guardado, até 2000 por leitura e 20 000 por ambiente): processos (1), conexões (3), arquivos
  criados (11), registro (12 a 14) e DNS (22), além da injeção em outros processos (8, 10 e 25). Assim o comportamento tardio da amostra não cai fora
  do teto de uma leitura. A tela mostra a **árvore de processos**, as listas e a **linha do tempo da
  execução**: processos, rede, DNS, arquivos e registro numa sequência só, com as marcas do ambiente
  (no ar, amostra aberta, prints, fim). Por padrão ela mostra só a amostra e o que ela abriu (a
  árvore pelo `ParentProcessGuid` do Sysmon, a partir do processo com o nome do arquivo); "Tudo"
  inclui o ruído do Windows. As horas saem no relógio da API (a VM isolada não sincroniza a hora).
  Os domínios e os IPs públicos entram nos IOCs sugeridos do relatório. Sem o Sysmon, ou num guest
  Linux, nada muda, e o motivo aparece na tela.
- **O que a amostra fez:** o primeiro bloco da execução traduz os eventos do Sysmon em frases ("apaga as
  cópias de segurança do Windows", "passa a iniciar junto com o Windows"), da mais grave para a mais
  leve. Cada frase abre os eventos que a provam e aponta a técnica do MITRE ATT&CK. Abaixo dela, a
  **matriz do ATT&CK** da execução junta esses comportamentos e as regras Sigma. As frases também saem
  na ficha impressa e no Markdown. Limites: só entra o que o Sysmon registra, e ele não registra
  leitura de arquivo (um ladrão de senhas que lê o cofre do navegador sem copiar não aparece). Uma
  lista vazia não quer dizer que a amostra é inofensiva.
- **Processos ligados à amostra:** a árvore de pai e filho não basta, porque malware costuma sair dela.
  Também contam como da amostra, cada um com o motivo na tela:
  - o processo que **recebeu uma thread remota** dela (evento 8), só a partir da injeção;
  - quem **roda um arquivo que ela gravou** (evento 11), aberto por qualquer processo;
  - o **comando que ela agendou, registrou como serviço ou pediu ao WMI** (`schtasks`, `sc`, `wmic`...),
    quando o Windows o abre;
  - o que o **WMI** (`WmiPrvSE.exe`) abre depois que ela começou, e o serviço do **Windows Installer**
    que atende um `.msi`.

  Vale para a linha do tempo, o Sigma, a pontuação de risco, a busca, a comparação e o dump de memória.
  É uma dedução pelo que o Sysmon registra: no WMI, por exemplo, o Sysmon não diz quem pediu.
- **Execuções anteriores:** cada ambiente que a amostra já teve fica na seção, recolhido, com os
  próprios prints, processos, Sysmon, linha do tempo e captura (rodar de novo não esconde a anterior).
- **Comparar execuções:** com duas ou mais execuções, o bloco **Comparar execuções** mostra, para
  duas delas (a atual entra na escolha), o que só uma fez e o que as duas fizeram: processos, injeção,
  consultas DNS, destinos de rede, arquivos criados, registro, detecções Sigma e alertas do
  Suricata. Antes da comparação, a API tira o que muda à toa de uma execução para outra: PIDs,
  GUIDs, o perfil e o SID do usuário (`HKU\S-1-5-21-…` vira `HKCU`), `%TEMP%`/`%APPDATA%` e nomes
  temporários (`tmp1A2B.tmp`). Por padrão a comparação usa só a amostra e o que ela abriu, e
  **Tudo** inclui o Windows. Serve para ver o que a amostra faz de diferente com e sem rede, com
  outro tempo de espera ou em outro template.
- **Fora da tela:** a linha do tempo sai em **CSV** ou **JSON** com os filtros da tela (o CSV abre
  no Excel com acentos, e o que viraria fórmula ganha um apóstrofo). Para analistas, a **ficha
  impressa** e o **Markdown dos relatórios** trazem o resumo da última execução: quando, quem, a
  execução automática, o Sysmon, os processos da amostra e, sem repetir, DNS, conexões, arquivos e
  registro. Console e credenciais nunca entram.
- **Tráfego de rede:** com o runner QEMU, o `-object filter-dump` grava um pcap por ambiente desde
  o boot. Ao encerrar, o pcap vai para o MinIO e o **Suricata** o lê com as regras **ET Open**
  (baixadas pela saída controlada, uma vez por dia). A seção "Tráfego de rede" mostra os alertas,
  as consultas DNS, os pedidos HTTP, as conexões TLS (com **JA4**, **JA3** e **JA3S**), os **bytes enviados
  e recebidos por destino**, os **arquivos transferidos** sem criptografia, com o SHA-256 dos que
  chegaram inteiros (até 64 MB), e o download do pcap (registrado na auditoria). Cada linha diz
  **qual processo** da VM fez a conexão, cruzando o destino com os eventos 3 e 22 do Sysmon ("—"
  quando ele não a registrou). Análises antigas não têm esses campos novos; os domínios e os IPs entram nos IOCs sugeridos, e um alerta soma na pontuação de
  risco. Ligue com `QEMU_CAPTURE=true` e `SANDBOX_CAPTURE_MODE=qemu` (ou `auto`); `SURICATA_URL`/
  `SURICATA_TOKEN` ligam o IDS. O caminho opcional RouterOS/TZSP usa o MikroTik CHR,
  `COMPOSE_PROFILES=netcap` e as variáveis `MIKROTIK_*`/`NETCAP_*`; nada disso é necessário com o
  filter-dump do QEMU. O pcap tem o tráfego da amostra, inclusive o que ela baixou: o backup com os
  arquivos o leva junto.

### Regras Sigma no Sysmon

Com o Sysmon no template, cada coleta passa os eventos **novos** pelas regras Sigma da
[SigmaHQ](https://github.com/SigmaHQ/sigma), em quatro coleções:

| Coleção | Origem na release | Situação |
|---|---|---|
| Principal | `sigma_core+.zip`: níveis crítico, alto e médio | ligada |
| Linux | as regras de Linux do mesmo zip, para as VMs Linux e Android | ligada |
| Ameaças emergentes | `sigma_emerging_threats_addon.zip`, sem as experimentais | ligada |
| Caça | a pasta `rules-threat-hunting` no mesmo tag, sem as experimentais | desligada; ligue regra a regra |

A SigmaHQ diz que as regras de caça não são para alertar, por isso vêm desligadas. Entram só as
regras de Windows e de Linux que o Sysmon cobre: criação de processo, rede, arquivos,
registro, DNS, DLL carregada, thread remota, acesso a processo, pipes, WMI, drivers e arquivos
apagados. Para essas regras, a leitura do Sysmon também traz os eventos 6 a 10, 15, 17 a 21, 23, 25 e
26. O resumo e a linha do tempo continuam com os cinco tipos de sempre.

- **Onde aparece:** o bloco **Detecções Sigma** de cada execução mostra o nível, a regra, as
  técnicas ATT&CK (links para o Histórico Global filtrado), o processo, quantas vezes casou e
  quando. Ao abrir a linha aparecem a descrição, o evento que casou, os falsos positivos conhecidos
  e o link da regra na versão usada. Por padrão só aparecem os processos da amostra e os que ela
  abriu, pela mesma árvore da linha do tempo. **Tudo** mostra também o que casou no resto do
  Windows.
- **Pontuação de risco:** só as detecções nos processos da amostra contam. Crítico vale 40, alto 30
  e médio 15, mais 5 por regra a mais, com teto de 50.
- **Avaliação:** os eventos são avaliados uma vez só. **Avaliar de novo** refaz a execução do zero.
  Quando as regras mudam (outra release vendorizada), a API reavalia todos os ambientes guardados
  na subida, em segundo plano.
- **Avaliador:** fica na própria API (`src/lib/sigma.ts`), sem serviço novo. Cobre:
  - os modificadores `contains`, `startswith`, `endswith`, `all`, `re`, `base64`, `base64offset`,
    `wide`, `windash`, `cidr`, `exists`, `gt`/`gte`/`lt`/`lte`, `cased` e `fieldref`;
  - o valor `null`;
  - as condições com `and`, `or`, `not`, parênteses, `1 of`/`all of` e `them`.

  Ficam de fora `keywords`, agregações e correlações. Uma regra assim não entra, e o motivo fica no
  manifesto.
- **Atualizar as regras:**
  1. Baixe e extraia o `sigma_core+.zip` e o `sigma_emerging_threats_addon.zip` da release. Faça o
     checkout do mesmo tag do repositório (basta um sparse checkout de `rules-threat-hunting`); o
     `LICENSE` usado é o dele.
  2. Rode `node --import tsx scripts/vendor-sigma.mjs <tag> <LICENSE> <core+> <ameaças emergentes> <repositório>`
     em `apps/api`.
  3. O script grava `apps/api/sigma/sigmahq/`, `sigmahq-et/`, `sigmahq-hunting/` e o `manifest.json`
     (versão, coleções, contagens e exclusões).

  As regras seguem a **DRL 1.1**, e o nome e o link de cada uma aparecem na tela.

#### Regras da equipe e o catálogo (Navegador › Regras Sigma)

Analistas e administradores mantêm as regras próprias da equipe e escolhem quais regras da SigmaHQ
valem no ambiente:
- **Regra da equipe:** o YAML da regra, com **Validar** (o mesmo avaliador das detecções diz o que
  entendeu: título, nível, eventos do Sysmon e técnicas, ou o motivo de não compilar) e **Testar
  numa execução**. O teste mostra quantos eventos casaram e os primeiros 20, com o processo e se ele
  é da amostra, e não grava nada. O `title` do YAML é o nome da regra, e o `id` é obrigatório.
- **Ao salvar, ligar ou desligar:** as detecções da regra são refeitas em segundo plano em todas as
  execuções guardadas, e a lista mostra "avaliando". Nada conta duas vezes: cada execução é refeita
  com a coleta travada, e os eventos que ainda não foram avaliados passam pela regra na coleta
  normal. Desligar ou excluir tira as detecções dela de todas as execuções.
- **Catálogo SigmaHQ:** busca por título, id, caminho ou técnica, filtro por nível, por coleção e por
  ligada ou desligada, e quantas execuções cada regra disparou. **Desligar** uma regra que só faz ruído no
  ambiente tira as detecções dela de todas as execuções. **Ligar** de novo refaz.
- **Na execução:** a detecção de uma regra da equipe aparece com "da equipe" e leva ao editor, no
  lugar do link do GitHub. Ela pesa no risco pelo nível, como as outras.
- **Auditoria:** criar, alterar (inclusive ligar e desligar, também as da SigmaHQ) e excluir.

### Busca nos eventos do sandbox

**Navegador › Busca no sandbox** procura nos eventos do Sysmon de **todas** as execuções guardadas:
quem rodou um comando, gravou um caminho, consultou um domínio ou carregou uma DLL. É só para
analistas e administradores.
- **Filtros** (ficam no endereço da página):
  - o campo: qualquer um, processo, linha de comando, arquivo, registro, rede, DNS, hash, DLL
    carregada ou pipe;
  - o operador: contém, é igual a, começa com, termina com ou expressão regular (a do Postgres, sem
    diferenciar maiúsculas, até 200 caracteres);
  - o tipo de evento, o período das execuções e os processos (todos ou só os da amostra).
- **Resultado por execução**, da mais recente para a mais antiga: a amostra, quando rodou, quantos
  eventos casaram e os três primeiros. **Ver os eventos** abre a lista paginada dos que casaram.
  **Abrir a execução** leva à ficha da amostra com aquela execução aberta.
- **Só os da amostra** usa a mesma árvore de processos da linha do tempo, montada para cada execução.
  As execuções sem nenhum evento da amostra saem antes de montar a página.
- **Limites:** as 300 execuções mais recentes que casam (a tela avisa quando chega nele) e 15 s por
  consulta. Uma regex inválida ou uma busca lenta demais voltam com o motivo. O CSV traz até 10 mil
  eventos.
- **Da linha do tempo:** ao passar o mouse num evento, **buscar em outras execuções** abre a busca
  com o processo, o destino, a consulta DNS, o arquivo ou a chave daquele evento.
- **Desempenho:** um índice de trigramas (`pg_trgm`) sobre o texto do evento atende os operadores de
  texto. Com 500 mil eventos em mil execuções, a busca leva cerca de 4 ms com o índice, contra 0,25
  a 2,6 s sem ele. A expressão regular não usa o índice. Se o usuário do banco não puder criar a
  extensão, a migração segue sem o índice e a busca funciona, só mais lenta.

### Dump de memória dos processos da amostra

A API não tem caminho do host para a memória da VM: o runner não expõe `pmemsave`. Em vez disso, o
dump é dos **processos da amostra**, dentro do clone, pelo mesmo agente do Sysmon (QGA):

1. **Processos:** saem da árvore da amostra no Sysmon e são conferidos vivos na lista do agente,
   pelo nome e pelo processo pai. O Windows reaproveita PIDs: no teste real, um `conhost` que tinha
   sido da amostra já era o console do próprio agente. O `conhost.exe` nunca é despejado. Os processos em que ela injetou
   código também entram, menos os críticos do Windows (`lsass.exe`, `csrss.exe`...).
2. **Dump:** `MiniDumpWriteDump` com a memória inteira e as informações das regiões, compactado com
   gzip em `%TEMP%`.
3. **Transferência:** o gzip é lido em pedaços de 768 KB (Base64 na saída do agente; com 2 MB o
   qemu-ga do Windows cai), conferido pelo SHA-256, guardado no MinIO e apagado da VM.

O serviço `extract` então lê o minidump:

- as **regiões privadas executáveis** (código que não veio de um arquivo do disco), com a proteção,
  a entropia e os primeiros bytes;
- os **PEs dentro delas** (desempacotados ou injetados), realinhados para o formato de arquivo. Cada
  um vira **amostra filha** e passa pelo YARA, pelo capa, pela emulação e pela configuração como
  qualquer envio;
- as **URLs** da memória privada;
- a **configuração de famílias** nas regiões (as regras e os extratores do CAPE).

**Como pedir:**

- na janela de abertura, a caixa **Capturar a memória da amostra depois de executá-la** (junto com
  a execução automática) agenda a captura para `SANDBOX_MEMDUMP_DELAY_S` (padrão 120 s) depois de a
  amostra rodar. Nos primeiros 15 minutos, se ela injetar código em outro processo (Sysmon 8 e 25), o
  dump do alvo sai na hora, sem esperar o agendado. Se a amostra terminar, o próprio Windows deixa um dump
  completo do último instante dela (o recurso *silent process exit*, para programas), e o DeepLook o
  recolhe: um loader que roda por dois segundos não escapa mais. A amostra poderia achar essa
  configuração no registro;
- com o ambiente no ar, o botão **Capturar memória agora**, no bloco **Memória dos processos da
  amostra**.

O bloco mostra cada dump (processo, tamanho, regiões suspeitas, amostras filhas e URLs) e o link do
`.dmp.gz`. O download fica na auditoria. Tetos: `SANDBOX_MEMDUMP_MAX_MB` (padrão 512 MB por processo;
`0` desliga) e `SANDBOX_MEMDUMP_MAX_PROCESSES` (padrão 4). No teste real, o dump de um processo
pequeno levou cerca de 20 s (11 MB, 4 MB com gzip). O Volatility 3 não lê minidump: a busca das
regiões é a do `malfind`, feita no próprio dump.

### Sandbox automático no envio

Em **Administração › Configurações**, o admin pode mandar para o sandbox tudo o que for enviado. Vem
desligado. Cada amostra entra numa fila e roda sozinha, com usuário simulado e dump de memória, na rede
padrão (nunca na internet real); quando o analista abre a ficha, o comportamento já está lá.

- **O que entra:** programas (inclusive os enviados sem extensão ou com outra, pelo conteúdo), scripts e
  atalhos e, se marcado, documentos. Anexos de e-mail também entram. As amostras filhas do próprio
  sandbox e do desempacotador, não.
- **Quanto dura:** os minutos escolhidos, contados de quando a amostra abre. Depois, o ambiente se encerra.
- **Vagas:** quantos ambientes automáticos ao mesmo tempo, dentro do `SANDBOX_MAX_ACTIVE`; o resto fica
  para os analistas. Com o runner fora do ar, a fila espera.
- **Versões do Windows:** com mais de um template do Windows no runner, marque por quais cada amostra passa;
  ela roda uma vez em cada, uma depois da outra, e dá para comparar as execuções. Amostras de Linux e de
  Android vão para o template delas.
- O mesmo arquivo não roda duas vezes no mesmo template. Qualquer analista pode operar um ambiente automático.

### Usuário simulado

Instaladores e documentos esperam por alguém. Com **"Simular um usuário"** (marcado por padrão na execução
automática), o runner mexe no mouse da VM por fora, como um dispositivo USB, e um ajudante na sessão do
usuário aperta os botões que fazem a amostra andar: "Avançar", "Aceito", "Instalar", "Executar assim
mesmo", "Habilitar conteúdo"... Nunca "Cancelar", "Não" ou "Desinstalar". Os cliques ficam registrados,
com a janela. Enquanto alguém está com o console aberto, o mouse simulado para.

O ajudante é um PowerShell oculto na VM: uma amostra que liste processos pode vê-lo.

### Scripts como rodaram

O DeepLook liga na VM, antes da amostra, dois registros do próprio Windows: o de blocos do PowerShell
(evento 4104) e o AMSI, por onde passam macros do Office, VBScript, JScript, PowerShell e assemblies .NET
carregados da memória. Assim o analista lê o script **depois** de desfeita a ofuscação de fora, com o
risco, os achados e as URLs (que vão para os IOCs sugeridos). Um assembly .NET inteiro vira amostra filha.
O template não muda. `SANDBOX_SCRIPTS=false` desliga.

Uma amostra que desativa o AMSI ou o registro do PowerShell deixa de aparecer aqui dali em diante (a
tentativa costuma aparecer, e vira comportamento). Por evento, o AMSI guarda até 64 KB.

### Árvore de processos

É a primeira coisa a ler depois dos comportamentos: quem abriu quem, a partir da amostra, com a cor do pior
achado de cada processo. O que foi ligado por injeção, tarefa agendada, WMI ou arquivo gravado também entra, com
o motivo. Clicar num processo abre a ficha dele: linha de comando, usuário, integridade, pasta, SHA-256, achados e
tudo o que ele fez (rede, DNS, arquivos criados e apagados, registro, módulos sem assinatura, pipes).

### Links

Uma amostra do tipo **link** abre no navegador de uma VM Windows: **"Abrir ambiente isolado"** na barra de
ferramentas. Ela roda sozinha; o diálogo escolhe o navegador (Edge, Chrome, Firefox ou Internet Explorer, entre os
instalados no template). Para ver a página de verdade, escolha a internet real: na simulada, todo endereço
responde uma página genérica. O que a página baixar é recuperado como amostra filha.

### País da vítima

Há malware que só age em um país, e outros que desistem em alguns. No diálogo, **"País da vítima"** troca o
idioma, o teclado, a região e o fuso antes de a amostra abrir. O idioma de exibição do Windows continua o do
template. No Android, o sistema reinicia no idioma escolhido.

### Arquivos para a VM no ar

**"Enviar arquivo à VM"**, no painel com o ambiente no ar, põe um arquivo (até 100 MB) na área de trabalho da VM, ou
em `/tmp` no Linux: a senha de um pacote, um documento isca, uma segunda amostra. Fica no histórico da amostra,
com o SHA-256.

### Gravação da tela

O runner grava a tela da VM: um quadro por mudança, no máximo um a cada `QEMU_RECORD_EVERY_S` (2 segundos). Depois
que o ambiente encerra, **"Gravação da tela"** a reproduz, com a hora de cada quadro; os trechos parados passam
depressa. Ela cobre a execução inteira: ao encher (`QEMU_RECORD_MAX_FRAMES`, `QEMU_RECORD_MAX_MB`), metade dos
quadros sai e o intervalo dobra.

### Relatório completo e API

**"Relatório (JSON)"** baixa tudo de uma execução num arquivo: nota e motivos, família e
configuração do malware, cada evento com a hora e o processo, dumps de memória, os endereços do pcap e da gravação, comportamentos, ATT&CK, Sigma, Suricata, árvore de
processos, rede com o conteúdo aberto, chamadas de API, scripts, mutexes e arquivos gravados. Com um token de API
de analista, um SOAR abre o ambiente (`POST /api/entries/:id/sandbox`), acompanha as execuções e lê o relatório
(`GET /api/sandbox/:id/report`); veja `GET /api/openapi.json`.

### Chamadas de API (experimental)

Com **"Registrar as chamadas de API"** no diálogo (desmarcado por padrão), o DeepLook abre a amostra com um
monitor carregado nela. O painel passa a mostrar o que as outras fontes não veem:

- os dados **antes de cifrar** e depois de decifrar, com a chave, quando a amostra usa a criptografia do
  Windows;
- cofres de senhas de navegador e carteiras de criptomoeda abertos **para leitura**;
- mutexes, teclado, área de transferência e tela, verificação de máquina virtual, depurador ou idioma;
- quais chamadas partiram de **código que só existe na memória** (desempacotado ou injetado).

Ele acompanha os processos filhos, em 32 e 64 bits. Chamadas repetidas contam numa linha só, e cada função
tem um limite de linhas por processo, com o total. O texto mostra os primeiros 512 bytes de cada buffer.

- **Dá para perceber:** o monitor é uma DLL dentro da amostra e muda o começo das funções do Windows que
  observa. Uma amostra que confira isso pode agir diferente: rode também sem o monitor.
- Ele não vê uma amostra que chama o kernel direto, nem a criptografia que ela traz no próprio código.
- Vale para programas, DLLs e scripts. Instaladores (`.msi`), documentos e atalhos abrem como sempre, sem ele.
- O código está em `apps/api/apimon`, compilado junto com a imagem da API.

### Amostras de Linux

Programas ELF e scripts de shell rodam numa **VM Linux**. O template é construído uma vez, no servidor, sem
nenhuma ISO (o Ubuntu 24.04 e os pacotes vêm dos repositórios oficiais):

```bash
./scripts/sandbox-linux.sh
```

Dali em diante, o DeepLook escolhe o template pela amostra; o diálogo deixa trocar. Sem um template Linux,
abrir uma amostra de Linux é recusado com o motivo. O template Windows não muda.

- A amostra roda como `root`, a partir de `/tmp`. Programas de **ARM e MIPS**, comuns em malware de
  roteador, rodam por emulação, sem as bibliotecas dessas arquiteturas: os estáticos funcionam.
- Árvore de processos, linha do tempo, rede (com o TLS aberto para os programas que usam os certificados do
  sistema), arquivos gravados, Sigma, comparação, reinício e sandbox automático funcionam como no Windows. Os
  eventos vêm do Sysmon para Linux e da auditoria do kernel, que traz conexões e os processos que se dividem sem abrir
  outro programa, como todo daemon faz.
- Comportamentos próprios: cron, systemd, `authorized_keys`, `ld.so.preload`, módulo do kernel, shell
  reverso, leitura de senhas, firewall desligado, concorrentes encerrados, arquivo oculto em pasta temporária e
  outros.
- Só no Windows: dump de memória, usuário simulado, chamadas de API e scripts como rodaram.

### Amostras de Android

APKs (e pacotes `.xapk`/`.apks`) rodam numa **VM Android 12** (BlissOS, para x86, com tradução de ARM). O template é
construído uma vez, no servidor; baixa uns 2 GB:

```bash
./scripts/sandbox-android.sh
```

- O aplicativo é instalado com as permissões concedidas, inclusive a de desenhar sobre os outros, e abre sozinho. Sem
  ícone, recebe o aviso de que o aparelho ligou.
- **O que o aplicativo pede:** SMS enviados e lidos, contatos, localização, câmera, telas por cima de outros aplicativos,
  acessibilidade, administrador do aparelho, código carregado de fora, ícone escondido e dados antes de cifrar. O
  aplicativo nasce parado e só anda quando os ganchos (Frida) estão no lugar; ele pode percebê-los.
- Árvore de processos, rede com o TLS aberto (a CA do sandbox entra entre as do sistema; um aplicativo que fixa o
  certificado a recusa), arquivos gravados, usuário simulado, reinício e Sigma funcionam como nos outros sistemas.
- A primeira partida do template confere o que a análise precisa, e para com o motivo se faltar algo.
- Um aplicativo que exige os serviços do Google ou confere a integridade do aparelho pode se recusar a rodar.

### Reinício do Windows

**"Reiniciar o Windows durante a análise"** no diálogo, ou o botão no painel com o ambiente no ar, mostra o
que a amostra deixou para rodar sozinha: chave Run, tarefa, serviço ou pasta Inicializar. O reinício marcado
no diálogo acontece `SANDBOX_REBOOT_DELAY_S` (padrão 240) depois da execução, e nunca antes do dump de
memória e da recuperação de arquivos. Precisa do logon automático no template.

### Rede da VM

O diálogo de início deixa escolher a rede do ambiente:

| Modo | O que acontece | O que sai do servidor |
|---|---|---|
| **Isolada** | Nada responde | Nada |
| **Internet simulada** (padrão, `SANDBOX_NETWORK`) | O DeepLook responde no lugar dos servidores: DNS, HTTP, HTTPS, SMTP, FTP, NTP e ping | Nada |
| **Internet real** | As conexões TCP saem por um proxy próprio; só existe se o admin o ligar ([`docs/qemu.pt-BR.md`](qemu.pt-BR.md), seção 6) | O tráfego da amostra |

Quem faz isso é um gateway que o runner sobe para cada VM (`apps/qemu-runner/gateway`), sem privilégio
nenhum: ele recebe os quadros Ethernet do QEMU e termina as conexões ali dentro.

- **Conversas de rede da VM:** cada consulta DNS, pedido HTTP com cabeçalhos e corpo, e-mail (conta,
  senha, destinatários e mensagem), login e envio por FTP e conexão em protocolo próprio, com o
  processo responsável quando o Sysmon o registrou. Os corpos mostram os primeiros 8 KB, o tamanho e o
  SHA-256.
- **TLS aberto:** cada ambiente tem a sua CA, que o DeepLook instala na VM antes da amostra e que
  morre com ela. O programa que confere o certificado (*pinning*) recusa a primeira conexão; na
  internet real, as seguintes para o mesmo destino passam sem abrir. O link **"Baixar as chaves do
  TLS"** traz o arquivo que faz o Wireshark abrir o pcap.
- **Arquivos baixados** na internet real (programas, scripts, pacotes) viram amostras filhas, junto com
  os gravados, mesmo que a amostra nunca os escreva no disco.
- **Endereços simulados:** na internet simulada, cada nome recebe um endereço de `198.18.0.0/15`, faixa
  reservada a testes. Eles não entram nos IOCs sugeridos; os nomes, sim. O IP público que a amostra
  descobre é `203.0.113.47`.
- **Na internet real**, e-mail é sempre respondido pelo simulador (não sai spam), e SSH, Telnet, SMB,
  RDP, WinRM, VNC e bancos de dados são recusados, assim como a rede interna e os metadados de nuvem.
  Só TCP e DNS saem: o QUIC cai para HTTPS, e o resto do UDP fica anotado como barrado. Há tetos por
  ambiente: 50 MB enviados, 1 GB recebido, 200 conexões simultâneas e 600 novas por minuto.

Com o TLS aberto, o certificado e o JA3S que o Suricata lê no pcap são os do gateway, então a tela não os
mostra; o certificado do servidor de verdade aparece na conversa. Só IPv4.

### Arquivos gravados pela amostra

O segundo estágio costuma existir só dentro da VM, que é destruída no fim. O DeepLook recupera os
arquivos que a amostra gravou (evento 11 do Sysmon) e cria uma **amostra filha** com cada um, que passa
pela análise de qualquer envio. Isso acontece uma vez, `SANDBOX_MEMDUMP_DELAY_S` depois da execução
automática (e depois do dump de memória), e quando o analista clica em **"Recuperar arquivos agora"**.
Entram, nesta ordem, programas e scripts, pacotes e documentos com macro, e arquivos de dados, até
`SANDBOX_DROPPED_MAX_FILES` (padrão 10) de `SANDBOX_DROPPED_MAX_MB` (padrão 32 MB). O que ela já tinha
apagado, o que é cópia dela mesma e o que a VM não deixou ler aparecem com o motivo. Precisa do Sysmon
no template.

### Execução automática da amostra

O ambiente abre pelo botão **"Abrir ambiente isolado"** da barra de ferramentas da amostra (analistas,
arquivo presente, nenhum ambiente ativo). Ele mostra um diálogo com as opções de início e o botão
**"Iniciar ambiente"**, que abre a janela do console e leva à aba Análise; um erro (como o limite de
ambientes) aparece no próprio diálogo. Com um ambiente ativo, o mesmo lugar da barra vira **"Abrir
console"** (no ar) ou **"Ir para o ambiente"** (subindo ou encerrando). O "Abrir novo ambiente" da
janela do console usa o mesmo diálogo, e a própria janela passa a mostrar o ambiente novo. O
diálogo também escolhe a **duração** (de 15 min até `SANDBOX_TTL_MINUTES`, o padrão; o painel ainda
estende) e, com a captura de rede configurada, se **este ambiente** grava o tráfego (marcada por
padrão). A caixa **"Executar a amostra automaticamente"** do diálogo
(lembrada no navegador) pede que o DeepLook rode a amostra sozinho, para uma análise rápida: abrir, esperar e ler os artefatos.
Depois que o Windows sobe e o Sysmon está no ar, a API, pelo `qemu-guest-agent`, copia a amostra do
CD para o `Downloads` do usuário logado, ejeta o CD e a abre **na sessão dele**, por uma tarefa
agendada interativa: ela aparece no console e nos prints, como se o analista a tivesse aberto. A amostra é
aberta pela associação do Windows; o `.ps1` roda pelo PowerShell, o `.msi` pelo `msiexec` e a `.dll`
pelo `rundll32`, na **função** escolhida no diálogo (o nome ou `#ordinal`; sem escolha, a primeira). O
diálogo também aceita **argumentos** da linha de comando, para o programa que só age com `/install` ou
com uma senha; com eles, o arquivo é aberto direto, e não pelo `explorer.exe`. O painel
mostra o estado (aguardando, executada às HH:MM na sessão de quem, ou a falha com o motivo), e o
histórico da amostra registra a execução e quem a pediu.

- Sem o Sysmon no template, a amostra roda depois de 3 minutos de espera, e o painel avisa que a
  árvore de processos, a rede e o DNS não foram registrados.
- Sem usuário logado na VM, o pedido falha em vez de rodar como SYSTEM; configure o login automático
  no template ([guia do QEMU](qemu.pt-BR.md)).
- Sem o agente respondendo em 10 minutos, desiste com o motivo.
- Antes de abrir a amostra, o console do usuário vira o clássico (`conhost`) naquela VM descartável
  (o template não muda). No Windows 11, o console de um programa vai para o Windows Terminal, e a
  entrega logo depois da do lançador às vezes se perdia: a amostra ficava parada antes da primeira
  instrução, e o Sysmon só mostrava o ruído do Windows (visto num teste real com QEMU).
- Os artefatos (prints, processos, Sysmon, captura) ficam na seção do ambiente depois que ele
  acaba, também com o arquivo expurgado pela retenção ou com o sandbox desligado.
- Com a amostra ocupando a VM, o agente demora, e o runner/QGA desiste em uns 10 s ("got timeout"). As
  leituras (processos, Sysmon, andamento) repetem dentro do prazo delas em vez de perder a coleta;
  o pedido que executa a amostra não repete (rodaria duas vezes), e a falha manda conferir no console.
- A lista de processos de referência sai antes da amostra (uma coleta na hora, se ainda não houver
  nenhuma): "processos que surgiram" compara com ela.

### Limites, TTL e limpeza

- `SANDBOX_MAX_ACTIVE` / `SANDBOX_MAX_PER_USER` limitam quantos ambientes existem.
- `SANDBOX_TTL_MINUTES` define o prazo; o **reaper** roda a cada minuto e encerra o
  que venceu.
- No boot a API marca provisionamentos interrompidos como falha e remove as VMs e ISOs órfãs **que
  ela criou**: cada instalação guarda no banco um identificador, que vai na etiqueta `dl-<id>` das
  VMs (além da `SANDBOX_TAG`) e no nome das ISOs (`deeplook-<id>-*`). Com o runner QEMU a VM é um
  diretório de overlay e um processo; o estado do runner (`data/qemu/state.json`) e os VMIDs ativos
  são reconciliados com o banco. Duas instalações no mesmo runner/host não apagam mais os ambientes
  uma da outra; o que é de outra (ou de antes da marca) fica e aparece no log. Um backup restaurado
  em outro servidor leva o identificador junto.
- `GET /api/sandbox/health` (admin) mostra o diagnóstico: runner acessível, template, storage da
  ISO, credenciais do console e limites configurados. O template nunca é escrito; overlays e ISOs
  são descartados ao final.

### Comparação com uma sandbox comercial grande

O que o ANY.RUN lista nos planos (dezembro de 2026), ao lado do que o DeepLook tem:

| Assunto | DeepLook |
|---|---|
| Sistemas | Windows 10 (template feito da sua ISO, com a sua licença; Windows 11 com um template que você prepara), Linux (Ubuntu, com programas ARM e MIPS emulados) e Android 12. **Não** há Windows 7, macOS nem máquina ARM de verdade |
| Acesso interativo, mais tempo, reinício, arquivos enviados à VM | sim |
| Usuário simulado | sim, no Windows e no Android |
| Links no navegador | sim: Edge, Chrome, Firefox e Internet Explorer, entre os instalados |
| Árvore de processos, linhas de comando, registro, arquivos, módulos, pipes | sim (Sysmon) |
| Scripts já sem a ofuscação | sim (evento 4104 e AMSI), no Windows |
| Chamadas de API, chaves e dados antes da cifra | sim, no Windows e no Android; a amostra pode perceber |
| Rede: conteúdo do HTTPS, pcap, chaves, regras de IDS | sim (CA própria, Suricata) |
| ATT&CK, Sigma, YARA, configuração do malware (CAPE) | sim |
| Dump de memória, arquivos escritos, gravação da tela | sim; o dump só no Windows: agendado, na injeção e quando a amostra termina |
| Análise automática no envio | sim, em cada versão do Windows que você escolher |
| País e idioma da vítima | sim, dentro da VM; o tráfego sai pela **sua** saída, sem proxy residencial nem saída por país |
| Relatório em JSON e API | sim |
| Análises privadas | sempre: nada sai do seu servidor |
| Inteligência de milhões de análises públicas | **não**: só as suas amostras e os feeds que você ligar |
| Abrir em segundos | depende do seu servidor: cada ambiente liga o sistema |

**Como foi conferido.** Os comportamentos nomeados em 33 relatórios públicos do ANY.RUN (ransomware, ladrões de
dados, RATs, macros e Linux) foram comparados com os do DeepLook, e os que se repetiam e faltavam entraram. Ainda
não aparecem com nome: a família que uma assinatura de rede aponta (o alerta do Suricata a mostra), o país e o
dono da rede (ASN) de cada destino, e os passos miúdos de um script, que o DeepLook mostra pelo próprio script.
Os campos do relatório JSON deles, publicados na integração com o Cortex XSOAR, também foram conferidos um a um.
No nosso faltam: código de saída do processo, país, ASN, JARM e reputação por conexão, texto de depuração, objetos COM
por nome e a lista de programas e correções da VM. A mesma amostra não foi rodada nos dois serviços.

### Endpoints

| Método | Rota | Função |
|---|---|---|
| GET | `/api/sandbox/health` | Diagnóstico da integração (admin) |
| GET | `/api/entries/:id/hex` | Bytes do arquivo (`offset`, `length` até 4 KB), em base64 (analistas) |
| GET | `/api/entries/:id/hex/search` | Busca no arquivo inteiro (`q`, `kind=text\|bytes`): até 200 posições |
| GET | `/api/entries/:id/sandbox` | Sessão ativa da amostra (usada no painel) |
| POST | `/api/entries/:id/sandbox` | Abre o ambiente (analista); `{"autoRun":true}` executa a amostra sozinho, com `args` e `dllExport` opcionais, `interact` simula um usuário, `apiMonitor` registra as chamadas de API e `reboot` reinicia a VM no meio da análise, `network` (`isolated`, `fake` ou `internet`) escolhe a rede e `{"tlsInspect":false}` não abre o TLS na internet real, `minutes` (5 até `SANDBOX_TTL_MINUTES`) dá a duração e `{"capture":false}` desliga a captura de rede |
| GET | `/api/sandbox` | Lista ambientes (`?active=true`, `?scope=all` p/ admin) |
| GET | `/api/sandbox/:id` | Detalhe + estado atual da VM (polling do painel) |
| POST | `/api/sandbox/:id/extend` | Estende o prazo |
| POST | `/api/sandbox/:id/power` | Liga/desliga a VM (`{"action":"on"\|"off"}`) |
| DELETE | `/api/sandbox/:id` | Descarta (destrói a VM e apaga o ISO) |
| GET | `/api/sandbox/:id/console` | Caminho do WebSocket do console |
| GET | `/api/sandbox/:id/console/credentials` | Senha efêmera do console (auth VNC no handshake) |
| GET | `/api/sandbox/:id/console/ws` | WebSocket (proxy autenticado para o runner) |
| GET | `/api/sandbox/:id/screenshot` | Captura de tela (PNG) pelo `screendump` do QMP; o painel também pode capturar o canvas do noVNC |
| GET | `/api/sandbox/:id/scripts` | Scripts como rodaram; `/scripts/:id` baixa o texto inteiro |
| GET | `/api/sandbox/:id/api-calls` | Chamadas de API (`?categories=crypto,mutex&memory=true&page=1`) |
| POST | `/api/sandbox/:id/reboot` | Reinicia o sistema da VM |
| GET/PUT | `/api/admin/sandbox-auto` | Sandbox automático no envio (admin) |
| GET | `/api/sandbox/:id/network` | Conversas de rede (`?kinds=http,dns&page=1`) |
| GET | `/api/sandbox/:id/network/keys` | Chaves do TLS (SSLKEYLOGFILE), depois do fim do ambiente |
| GET/POST | `/api/sandbox/:id/dropped` | Arquivos que a amostra gravou: a lista e, com o ambiente no ar, a recuperação agora |
| GET | `/api/sandbox/:id/behavior` | O que a amostra fez, com as provas, e a matriz do ATT&CK |
| GET | `/api/sandbox/:id/artifacts` | Artefatos do ambiente: prints, processos, Sysmon, tráfego de rede e Suricata |
| GET | `/api/sandbox/:id/artifacts/:artifactId` | Um print guardado (PNG) |
| GET | `/api/sandbox/:id/timeline` | Linha do tempo do Sysmon (`scope=sample\|all`, `kinds`, `page`) e as marcas do ambiente |
| GET | `/api/sandbox/:id/timeline/export` | A linha do tempo inteira para baixar (`format=csv\|json`, `scope`, `kinds`) |
| GET | `/api/sandbox/:id/sigma` | Detecções Sigma da execução (regra, nível, ATT&CK, processo, se é da amostra) |
| POST | `/api/sandbox/:id/sigma/reevaluate` | Avalia de novo, do zero, os eventos da execução |
| GET/POST | `/api/sigma/rules` | Regras Sigma da equipe (lista, com as execuções que dispararam) e criar |
| PATCH/DELETE | `/api/sigma/rules/:id` | Editar, ligar/desligar (`{ enabled }`) e excluir uma regra da equipe |
| POST | `/api/sigma/validate` | Compila o YAML sem salvar |
| POST | `/api/sigma/test` | Testa o YAML numa execução (`sessionId`), sem gravar |
| GET | `/api/sigma/catalog` | Regras da SigmaHQ (`q`, `level`, `state=all\|on\|off`, `page`) |
| PATCH | `/api/sigma/catalog/:ruleId` | Liga ou desliga uma regra da SigmaHQ |
| GET | `/api/sandbox/hunt` | Busca nos eventos de todas as execuções (`field`, `op`, `value`, `kind`, `scope`, `from`, `to`, `offset`) |
| GET | `/api/sandbox/hunt/:sessionId` | Os eventos que casam numa execução (os mesmos filtros e `page`) |
| GET | `/api/sandbox/hunt/export` | O resultado em CSV (até 10 mil eventos) |
| GET | `/api/sandbox/:id/compare/:other` | Diff entre duas execuções da mesma amostra (`scope=sample\|all`) |
| GET | `/api/sandbox/:id/memory` | Dumps de memória da execução (processos, regiões, amostras filhas) |
| POST | `/api/sandbox/:id/memory` | Captura agora a memória dos processos da amostra (ambiente no ar) |
| GET | `/api/sandbox/:id/memory/:dumpId/download` | O `.dmp.gz` (na auditoria) |
| GET | `/api/sandbox/:id/summary` | Resumo da execução: processos da amostra, DNS, conexões, arquivos e registro |
| GET | `/api/entries/:id/sandbox/sessions` | Execuções (ambientes) da amostra, a mais recente primeiro |
| GET | `/api/sandbox/:id/pcap` | Baixa o pcap do ambiente (registrado na auditoria) |

---

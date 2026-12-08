# Análise de amostras

Antivírus, captura de links e todas as análises estáticas que a API executa sobre uma amostra.

[← Voltar ao README](../README.pt-BR.md)

## Antivírus (ClamAV)

O serviço `clamav` do `docker-compose.yml` roda o `clamd` e o `freshclam` (que atualiza
as assinaturas sozinho; a base fica em `./data/clamav`). A API conversa com ele pela rede
interna (porta 3310, sem expor para fora), enviando o conteúdo pelo protocolo
`INSTREAM`: nada é gravado em disco na API.

- **Automático:** cada arquivo enviado (inclusive os extraídos de um `.zip`) é varrido
  em segundo plano, sem atrasar o envio.
- **Na ficha:** seção **Antivírus (ClamAV)** com Limpo / Infectado (nome da assinatura) /
  Falha, motor, base e data. "Infectado" também aparece no topo. Analistas têm
  "Escanear de novo" (ou "Escanear agora" para arquivos anteriores ao antivírus).
- **Status do sistema:** linha "Antivírus (ClamAV)" com `clamd` respondendo, motor, base
  de assinaturas (alerta com mais de 2 dias) e varreduras e infectados em 24 h.
- **Memória:** o ClamAV usa cerca de 1,5 a 3 GB de RAM por causa da base.
- **Primeira subida:** o `freshclam` baixa a base (alguns minutos). Se o `clamd` subir
  antes de a base nova chegar, ele fica com a anterior até recarregar sozinho; o Status
  do sistema avisa "base de assinaturas desatualizada" enquanto isso. Para recarregar na
  hora: `docker compose exec clamav clamdscan --reload`.
- **Limite:** arquivos acima do `StreamMaxLength` do `clamd` (100 MB na imagem atual,
  menor que o `MAX_UPLOAD_MB` padrão de 200) aparecem como "Falha: arquivo maior que o
  limite do ClamAV". O resto do envio segue normal.
- **Desligar:** `CLAMAV_HOST=` (vazio) no `.env`; o serviço `clamav` pode sair do compose.
- O resultado não muda o veredito: quem decide continua sendo o analista.

## Captura da página de um link

Nas amostras do tipo link, o analista clica em **Capturar página** e um navegador isolado
(serviço `capture`, Chromium do Playwright) abre o link. Ficam guardados o print, o HTML,
os redirecionamentos, o certificado e o que foi bloqueado.

- **Isolamento:**
  - o contêiner `capture` fica só na rede `capture`, sem banco, MinIO ou ClamAV. A API o
    chama por essa rede, mas recusa conexões que venham dela;
  - a rede `capture` é **interna**: sem rota para fora, sem DNS externo e, com a opção
    `inhibit_ipv4` (Docker 28 ou mais novo), sem IP do host na bridge, então nem a LAN nem o
    próprio host são alcançáveis de lá. A única saída é o serviço **`egress`**, um proxy só de
    Node (sem navegador) que fica nessa rede e numa rede com saída. Assim a regra abaixo vale
    mesmo que o navegador seja comprometido e deixe de obedecer ao proxy dele. Num Docker
    anterior ao 28 a opção não foi conferida: a rede continua interna, mas o host pode seguir
    alcançável pelo IP da bridge;
  - o Chromium roda com o **sandbox próprio**: cada página é renderizada num processo com
    namespaces de usuário, PID e rede próprios e com o filtro seccomp do Chromium, então uma
    falha explorada no renderizador fica presa ali, sem chegar ao container. Para isso o
    `capture` usa um perfil seccomp próprio (`apps/capture/seccomp-chromium.json`): o padrão
    do Docker mais só o que o sandbox precisa (criar namespaces de usuário, PID e rede, e
    `chroot`). Montagens e os demais namespaces continuam barrados. O perfil é gerado por
    `node scripts/seccomp-chromium.mjs`, não edite à mão;
  - todo o tráfego do navegador passa pelo `egress`, que resolve o nome uma vez e **recusa
    endereços privados, loopback, link-local e de metadados de nuvem** (169.254.169.254),
    sem nova resolução de DNS. O que ele recusa volta para a ficha da captura;
  - WebRTC e QUIC desligados, sem downloads, contexto novo a cada captura;
  - roda como usuário sem privilégios, com `no-new-privileges`;
  - **um container por captura:** a raiz é somente leitura e o Chromium só escreve em `/tmp`
    (em memória, sem executáveis). Depois de responder, o processo sai e o Docker sobe um
    container limpo, então nem arquivo nem processo deixado por uma página chega à captura
    seguinte. Enquanto o container troca, a API espera a vez (até 2 minutos). Duas capturas
    seguidas ficam com pelo menos uns 10 s entre si, porque o Docker atrasa cada vez mais o
    reinício de um container que viveu menos que isso.
- **Saída para a internet:** o servidor precisa alcançar os links. Sem VPN, a captura abre
  links maliciosos **pelo IP da sua casa**. A rede `capture-egress` tem sub-rede fixa
  (`CAPTURE_EGRESS_SUBNET`) para o host mandá-la por uma VPN com roteamento por origem; o
  passo a passo está em [docs/implantacao.pt-BR.md](implantacao.pt-BR.md), passo 3.
- **Atualizar uma instalação:** `docker compose down` antes do `up -d --build`, porque o Docker
  não transforma em interna uma rede que já existe.
- **HTML:** só baixa como texto (`.html.txt`), nunca abre no navegador.
- **Páginas com a mesma aparência:** a captura guarda um hash perceptual do topo da página (o que
  a pessoa vê ao abrir, 1280×800), calculado no próprio serviço `capture` numa miniatura de
  17×16 em tons de cinza. Na aba **Relacionadas**, amostras cujas páginas diferem em até 10% dos
  bits aparecem como *Página com a mesma aparência (captura)*, mesmo em domínios, IPs e HTML
  diferentes: é o que liga o mesmo kit de phishing hospedado em vários lugares. Vale a captura
  mais recente da amostra contra todas as das outras; página quase em branco (erro, "site
  suspenso") fica sem hash, para não ligar todas as vazias entre si. Capturas feitas antes desta
  versão não têm o hash: capture de novo para entrar na comparação.
- **Limites:** 20 s para abrir a página, print de até 6.000 px de altura, HTML de até 2 MB,
  uma captura por vez (por container).
- **Desligar:** `CAPTURE_URL=` (vazio) no `.env`; o serviço `capture` pode sair do compose.
- **Host sem user namespaces:** se a captura responder "o sandbox do Chromium não subiu neste
  host", o kernel não deixa criar namespaces de usuário sem privilégio. Pode acontecer, por
  exemplo, no Ubuntu 24.04 com `kernel.apparmor_restrict_unprivileged_userns=1`, ou com
  `user.max_user_namespaces=0`. Libere no host. Só como saída de emergência,
  `CAPTURE_CHROMIUM_SANDBOX=false` no `.env` volta ao modo sem sandbox.
- **Token:** troque o `CAPTURE_TOKEN` (16+ caracteres), que vale para a API e para o
  serviço.

## Conteúdo do arquivo (hexadecimal)

Na aba Detalhes, para analistas, a seção **Conteúdo (hex)** mostra o arquivo em hexadecimal e texto,
de 4 em 4 KB, com o cabeçalho conhecido (MZ, ELF, PK, %PDF...) destacado. Nada é baixado nem
executado: a API lê do MinIO só a faixa pedida.
- **Buscar no arquivo:** por **texto** (sem diferenciar maiúsculas, em ASCII/UTF-8 e em UTF-16, o
  das strings do Windows) ou por **bytes** em hexadecimal (`4D 5A 90 00`). A API lê o arquivo
  inteiro em fluxo e devolve até 200 posições; cada uma abre o trecho dela, com os bytes destacados.
- **Ir para a posição:** em hexadecimal (`0x1A30`) ou decimal; "Mostrar os 4 KB anteriores" e
  "Mostrar mais 4 KB" andam a partir dali.
- **Mapa de entropia:** acima do hex, a entropia por bloco do arquivo inteiro (até 64 MB), com as
  seções, o overlay, os segmentos do ELF ou os arquivos do ZIP marcados embaixo. O clique abre o hex
  na posição.
- **Estrutura do formato:** PE, ELF, ZIP (e o que é ZIP: Office, JAR, APK, XPI) e LNK são lidos pelos
  leitores do Kaitai Struct (`.ksy` CC0-1.0, gerados em `apps/api/kaitai` por
  `scripts/vendor-kaitai.mjs`). Ao passar o mouse sobre um byte, aparece o campo e o valor
  (`MicrosoftPe.pe.coffHdr.numberOfSections = 6`).

## Análise estática de executáveis do Windows

Todo arquivo enviado passa pela análise estática (só leitura de bytes, numa thread com limite
de tempo e memória). Nos executáveis do Windows (PE), a seção **Análise estática** da ficha
mostra, além de seções, imports e empacotador:

- **Alertas** por gravidade: assinatura que não confere com o arquivo, executável escondido
  num recurso, seção gravável e executável, ponto de entrada fora do lugar, poucas
  importações com `GetProcAddress`/`LoadLibrary`, data de compilação no futuro, Rich header
  editado, manifesto que pede administrador, "diz ser da Microsoft" sem assinatura.
- **imphash** e **hash do Rich header**, iguais aos do `pefile` (e do VirusTotal). A aba
  **Relacionadas** liga amostras com o mesmo imphash ou o mesmo Rich header. O imphash só liga
  com tabela própria: .NET (todo ele importa só `_CorExeMain`) e tabelas de empacotador
  (menos de 10 funções) ficam de fora, senão ligariam amostras sem relação nenhuma.
- **Hashes de pivô**, cada um na aba **Relacionadas**:
  - **authentihash**: o SHA-256 do Authenticode, que não muda com a assinatura. Liga o mesmo programa
    assinado por outro certificado, e é o hash que o LOLDrivers e o VirusTotal publicam;
  - **exphash**: o MD5 dos nomes exportados, igual ao do `pefile` (só com 3 nomes ou mais);
  - **ícone principal**: um dHash de 64 bits da maior imagem do primeiro ícone. Liga o ícone igual ou
    quase igual (até 4 bits de diferença); um ícone que mais de 50 amostras usam (o padrão do Visual
    Studio, o de um instalador) não liga. **Ícone de documento:** o admin marca o ícone de uma
    amostra (o do Word, o de um PDF de campanha) como "ícone de documento", pelo botão ao lado do
    hash, e todo executável com ícone parecido ganha o alerta alto de isca, inclusive os que já
    estão na base; a lista fica em Administração > Configurações e nasce vazia (os ícones são de
    terceiros e não vêm no repositório);
  - nos executáveis Linux, o **telfhash** da Trend Micro (o TLSH das funções globais, distância até 50),
    e nos de macOS, o **symhash** de cada arquitetura (o MD5 dos símbolos importados, como o do
    VirusTotal).
- **Abuso conhecido**, em todo arquivo:
  - **driver do [LOLDrivers](https://www.loldrivers.io)** (vulnerável, usado para desligar o antivírus
    a partir do kernel, ou malicioso), pelo authentihash ou pelo SHA-256: alerta alto;
  - **ferramenta de acesso remoto legítima do [LOLRMM](https://lolrmm.io)** (AnyDesk, ScreenConnect,
    TeamViewer...), pelo produto, pelo nome original, pelo assinante ou pelos domínios de relay nas
    strings. Sozinha é só informação; entregue dentro de outro arquivo (anexo de e-mail, pacote), é o
    golpe do falso suporte e conta no risco;
  - **binário do sistema usado para baixar ou executar carga** (certutil, mshta, regsvr32, rundll32,
    bitsadmin, msiexec remoto, wmic, msbuild..., e as shells reversas do Linux), na linha de comando
    do script, do atalho, das ações do MSI ou das strings do executável. Só conta com o argumento que
    denuncia o abuso, com o link para a página do LOLBAS ou do GTFOBins.

  As listas do LOLDrivers e do LOLRMM (Apache-2.0) ficam em `apps/api/src/lib/lol/` e são
  atualizadas por `node apps/api/scripts/vendor-lol.mjs <drivers.json> <rmm_tools.json>`. O LOLBAS e o
  GTFOBins são GPL-3.0: a lista de binários é escrita no próprio projeto (`lolbins.ts`).
- **Criptografia e codificação** (em todo PE, ELF e Mach-O): as constantes de AES (S-box e tabelas),
  ChaCha/Salsa20, RC5/RC6, TEA, Blowfish, MD5, SHA-1, SHA-256 e CRC32, com a posição no arquivo, e
  as chaves RSA embutidas (blob do CryptoAPI ou do CNG, PEM), que viram alerta. Um **alfabeto Base64
  próprio** (64 caracteres únicos que não são o padrão) também vira alerta, e as strings do arquivo
  que ele decodifica em texto ou num executável aparecem ao lado: é o texto que a extração comum não
  vê.
- **Ferramentas do Rich header**: cada entrada com a ferramenta (C, C++, ASM, linker...) e a
  versão do Visual Studio, pela tabela do [richprint](https://github.com/dishather/richprint)
  (BSD-2-Clause, em `apps/api/src/lib/rich-products.json`; `node apps/api/scripts/vendor-richprint.mjs`
  a atualiza).
- **Depuração (PDB)**: o caminho do PDB que o linker gravou, com o **usuário** e o **projeto** tirados
  dele (`C:\Users\<usuário>\...\<projeto>\obj\Release\...`), a identificação da compilação (GUID e age,
  como no servidor de símbolos) e os tipos de entrada (POGO, REPRO...). O mesmo caminho ou a mesma
  compilação ligam amostras na aba **Relacionadas**.
- **Datas gravadas**: a do cabeçalho, a do diretório de debug, a das exportações e a dos recursos. Quem
  forja a data costuma trocar só a do cabeçalho, e a diferença vira o alerta de **data de compilação
  alterada** (timestomping). A compilação reprodutível (REPRO), que grava um hash no lugar da data, e a
  data fixa do Delphi não alertam.
- **Assinatura Authenticode**: quem assinou, quem emitiu, validade, impressão digital, carimbo
  de tempo e a cadeia que veio no arquivo. A situação diz se o arquivo foi **alterado depois de
  assinado** e se a assinatura confere com o certificado. A cadeia **não** é conferida contra
  as raízes confiáveis do Windows (a API não as tem): "íntegra" quer dizer íntegra, não
  confiável.
- **Recursos** (tipo, idioma, tamanho, entropia e o que há dentro), **informações de versão**
  (empresa, nome original...), **manifesto**, **exports** (com encaminhamentos), **TLS
  callbacks**, **dados anexados** (overlay, fora a assinatura) e **checksum**.
- **.NET**: runtime, assembly, referências, as funções nativas chamadas por **P/Invoke**,
  chamadas sensíveis (`Assembly.Load`, `WebClient`, `Process.Start`...), marcas de ofuscador e os
  **recursos embutidos** no assembly (nome, tamanho, entropia e conteúdo).
- **Baixar os recursos separados**: quem enviou e os analistas baixam cada recurso da lista (Win32 e
  .NET), ou todos de uma vez. O ícone e o cursor saem remontados como `.ico` e `.cur` (o executável os
  guarda aos pedaços), e o bitmap sai como `.bmp`, com o cabeçalho de arquivo refeito: abrem em
  qualquer visualizador. Imagens saem como arquivo; o resto (executável, binário, script) sai dentro
  do ZIP com a senha `infected`, como a amostra. Cada download vai para a Auditoria.
- O **UPX** é reconhecido também pelo código de entrada, com as seções renomeadas.

As amostras enviadas antes ganham a análise nova em segundo plano, uma de cada vez, depois que
a API sobe; um analista também pode pedir **Analisar de novo** na ficha. A comparação de
amostras (A × B) mostra imphash, Rich header e quem assinou.

## Canais de exfiltração

Para onde a amostra manda o que rouba e com que credencial: é o C2 e a prova ao mesmo tempo. A seção
**Canais de exfiltração** da ficha junta o que as análises acharam nas strings, nas camadas
decodificadas dos scripts, nas strings do FLOSS, no código do ILSpy e do CFR, na emulação e na
configuração do CAPE:
- token de bot do Telegram e o `chat_id`;
- webhook do Discord e do Slack, e webhooks de coleta (webhook.site, Pipedream);
- servidor SMTP, e o usuário e a senha de e-mail quando o código os passa juntos
  (`NetworkCredential`, `PasswordAuthentication`);
- FTP (com a credencial na URL, quando há);
- sites de paste (Pastebin, paste.ee, rentry, gist), túneis (ngrok, Cloudflare Tunnel, serveo,
  playit) e chaves de nuvem e de API (AWS, Google, GitHub, Slack).

Detalhes:
- **Nada é consultado.** Um token dá o controle do bot a quem o usa, e o chat costuma guardar os
  dados das vítimas.
- **A credencial inteira é só para analistas.** Para os outros, o token, a senha e o segredo do
  webhook saem cortados em qualquer lugar da ficha: na lista, nas camadas do script, nas URLs, nos
  IOCs sugeridos e nas strings do FLOSS.
- **Risco:** canal com credencial soma +30 (+5 por tipo a mais, teto 40). Túnel ou webhook sem
  credencial soma +10. O host próprio (SMTP, túnel) vai para os IOCs sugeridos.

## Análise de funções (capa e FLOSS)

Cada executável do Windows ou do Linux enviado (até `CAPA_MAX_MB`, 32 MB) entra numa fila, e o
serviço `capa` o analisa em segundo plano, `CAPA_WORKERS` de cada vez (2 por padrão, um
contêiner por análise), os arquivos menores primeiro; quem espera há mais de 30 minutos passa à
frente. Um executável grande ou em Go prende o seu contêiner por até 15 minutos (os tetos do capa e
do FLOSS) sem parar a fila inteira. Nada é executado: as duas ferramentas da Mandiant leem e emulam
o código.

- **[capa](https://github.com/mandiant/capa)** diz o que as funções fazem ("injeta thread em
  outro processo", "contém strings montadas na pilha", "carrega assembly .NET"), com o grupo, as
  técnicas **ATT&CK**, o **MBC** e os endereços das funções. As técnicas viram o botão **Inserir
  técnicas sugeridas pelo capa** no Novo relatório.
- **[FLOSS](https://github.com/mandiant/flare-floss)** recupera as strings que só existem na
  execução (montadas na pilha ou decifradas), que a extração comum não vê. Os indicadores nelas
  entram nas sugestões de IOC. Só em executáveis do Windows.
- **Na ficha:** seção **Análise de funções (capa)** com a situação (na fila, analisando,
  concluída, falhou e por quê), as capacidades (as de risco em destaque), as técnicas e as strings
  escondidas. Analistas pedem **Analisar de novo**; todos que veem a amostra veem a análise. Por
  token de API: `GET /api/entries/:id/capa`.
- **Tempo:** de segundos a minutos. Cada ferramenta tem um teto (`CAPA_TIMEOUT_S`,
  `FLOSS_TIMEOUT_S`); um executável com milhares de funções pode estourar, e a falha diz
  "tempo esgotado". Em executáveis do Windows de até `CAPA_REUSE_MAX_MB`, o FLOSS carrega a análise
  que o capa acabou de fazer em vez de refazê-la: o mesmo resultado, uns 15% mais rápido nos
  comuns, e num executável em Go de 2 MB o FLOSS caiu de 299 s (estourava o teto) para 191 s.
- **Só o nível do arquivo:** se a análise de funções de um executável do Windows não termina (tempo
  ou memória), o serviço ainda roda as regras do nível do arquivo (o backend `pefile` do capa:
  importações, strings, seções), em segundos e com teto `CAPA_FILE_TIMEOUT_S`. A ficha mostra
  "só o nível do arquivo", o motivo da completa e as capacidades sem endereços de função. Num Go de
  8,7 MB que gastava os 600 s e saía vazio, vieram 5 regras em 11 s. Nos executáveis do Linux não há
  essa alternativa; a ficha explica por que a análise não terminou.
- **Isolamento:** contêiner sem rede nenhuma (rede interna `analysis`, só com a API), sem root,
  sem capacidades, raiz somente leitura e `/tmp` em memória sem execução. Como a captura, um
  **contêiner novo a cada análise**: a API espera o novo estar livre antes de mandar o próximo
  arquivo. Serviço fora do ar: a análise volta para a fila e tenta de novo (até 3 vezes).
- **Status do sistema:** linha "Análise de funções (capa)" com as versões, cada réplica (livre,
  ocupada ou sem resposta), a fila (esperando e analisando), a espera do mais antigo e as análises
  em 24 h. Fica em aviso com uma réplica sem resposta ou com o mais antigo esperando há mais de 1 h.
- **Versões:** capa 10.0.0 e FLOSS 3.2.0, com as regras e as assinaturas da mesma versão do capa,
  baixadas no build e conferidas pelo hash. As dependências Python ficam travadas com hash em
  `apps/capa/requirements.txt` (gerado de `requirements.in`). Para subir o capa, troque a versão
  no `requirements.in`, regenere o lockfile e troque no `Dockerfile` as URLs, os hashes e
  `CAPA_RULES_VERSION`; o Dependabot não sobe o capa nem o FLOSS sozinho.
- **Desligar:** `CAPA_URL=` (vazio) no `.env`; o serviço `capa` pode sair do compose.

## Análise com o Ghidra

Um analista pede **Analisar com o Ghidra** na seção da ficha; o serviço `ghidra` roda o Ghidra
headless (12.2) em segundo plano, um por vez, e a ficha mostra:

- o **programa** (formato, processador, compilador, base e entrada) e quantas funções há;
- o **pseudo-C** do ponto de entrada e das funções que mais chamam **APIs sensíveis** (injeção,
  rede, persistência, criptografia, antianálise; a lista está em `apps/ghidra/sensitive-apis.txt`),
  com quem chama cada uma. Importação por ordinal do ws2_32 vira o nome, pela mesma tabela do
  `pefile` que o imphash usa;
- as **maiores funções**, com complexidade e as APIs que chamam;
- o **pseudo-C de todas as funções**, numa janela aberta por **Ver todas as funções**: a lista à
  esquerda, com busca por nome ou endereço, "só as que chamam APIs sensíveis", "esconder as de
  biblioteca" e ordem; à direita, o código com números de linha e realce, as APIs que a função chama
  e quem a chama. O nome de uma função chamada no código leva a ela, com voltar e avançar. A **Busca
  no código** procura um texto no pseudo-C de todas as funções e lista, por função, as linhas em que
  ele aparece; cada linha abre a função nela, com as ocorrências marcadas. Cada bloco do pseudo-C da
  ficha tem **Abrir na janela**;
- o **projeto `.gzf`**, para abrir no Ghidra local já analisado.

Detalhes:

- **Só executáveis do Windows e do Linux**, até `GHIDRA_MAX_MB`. **.NET fica de fora**: o Ghidra não
  descompila o código intermediário (IL), e o resultado seria só o stub do CLR.
- **Tempo:** de 12 a 20 s nos executáveis de teste (o Java sobe a cada análise). Num executável
  grande, a análise automática para em 70% de `GHIDRA_TIMEOUT_S` e o resumo ainda sai, parcial.
- **Binários grandes:** cada processo do descompilador nativo tem teto de memória
  (`GHIDRA_DECOMPILER_MAX_MB`): numa função em que ele cresceria sem limite, só ela fica sem
  pseudo-C, em vez de o contêiner esgotar a memória e não sair nada. Acima de `GHIDRA_LIGHT_MB`, a
  análise começa sem o analisador de `switch`, que dobra o tempo; a ficha mostra "Mais leve, pelo
  tamanho do binário", e o código alcançado só por tabelas de salto pode ficar de fora (de 2% a 3%
  das funções nos medidos). No `python3.13` (6,8 MB), que antes passava de 10 GB e não terminava:
  320 s, 2,4 GB, 6403 funções e o pseudo-C de todas menos 31.
- **Pseudo-C de todas as funções:** sai na mesma passada, em paralelo (o ponto de entrada e as que
  chamam APIs sensíveis primeiro, as de biblioteca por último), com prazo de `GHIDRA_TIMEOUT_S` menos
  90 s. O que não couber no prazo, ou passar de `GHIDRA_MAX_PSEUDO_MB` de código somado, aparece na
  lista sem código e com o motivo; a lista para em 20 000 funções, e cada uma em 256 mil caracteres.
  Medido no Ghidra 12.2: o `bash` (2041 funções) sai inteiro em 70 s, com 750 KB. O texto mora no
  MinIO **fora de `samples/`** (não tem os bytes da amostra): fica depois da retenção, entra no
  backup sem amostras e sai na exclusão definitiva ou ao analisar de novo. Ver e navegar: quem vê a
  amostra, como o resumo (a API de tokens também lê a lista, cada função e a busca). A busca lê o
  texto em fluxo, sem índice: texto literal, até 200 funções e 10 linhas por função na resposta, 10 s
  de prazo, 30 buscas por minuto por sessão e 4 ao mesmo tempo na API. **Baixar tudo (.c)**: só
  quem enviou e os analistas, na Auditoria, como o `.gzf`. Análises anteriores mostram "analise de
  novo para ver todas as funções".
- **O `.gzf` tem os bytes da amostra.** Baixá-lo segue a regra de baixar a amostra (quem enviou e os
  analistas) e fica na Auditoria. Ele mora no MinIO junto das amostras: o backup sem amostras o
  deixa de fora, e a retenção e a exclusão definitiva o apagam com o arquivo.
- **Isolamento:** como o capa, rede interna só com a API, sem root, sem capacidades, raiz somente
  leitura, `/tmp` em memória sem execução e um contêiner novo a cada análise.
- **Imagem:** 1,45 GB (Debian, OpenJDK 25 sem os `jmods` e o Ghidra sem documentação, extensões,
  servidor e depurador). O pacote é conferido pelo SHA-256 publicado. O guava 32.1.3 que o Ghidra 12.2
  traz tem CVE alta; o build o troca pelo 33.7.2, conferido pelo hash. Ao subir o Ghidra, troque no
  `Dockerfile` a URL, o hash e `GHIDRA_VERSION`, e veja se a troca do guava ainda é necessária.
- **Memória:** o contêiner tem teto de 6 GB, mas só gasta durante uma análise (700 MB nos
  executáveis de teste; de 1,1 a 1,5 GB em executáveis de 1 a 4 MB, com o pseudo-C de todas as
  funções).
- **Desligar:** `GHIDRA_URL=` (vazio) no `.env`; o serviço `ghidra` pode sair do compose.
- **Function ID:** além das bases do Visual Studio que vêm no Ghidra, a imagem monta no build as do
  MinGW-w64 (runtime, libgcc e zlib, de 32 e de 64 bits, dos pacotes do Debian). As funções dessas
  bibliotecas ganham o nome certo e somem quando você oculta as de biblioteca; a ficha mostra quantas
  foram reconhecidas e de quais bibliotecas. O build das bases leva uns 10 minutos e fica no cache.
  Não há base de OpenSSL nem de Delphi: o Debian não tem o OpenSSL para MinGW, e a RTL do Delphi é
  proprietária; os nomes do runtime do Go vêm do analisador de Go do Ghidra e do GoReSym.
- **BSim (código parecido em outras amostras):** cada análise grava as assinaturas das funções do
  autor (sem as de biblioteca) numa base H2 no volume `ghidra-bsim` e, antes, consulta as de todas
  as amostras já analisadas. A ficha mostra as funções parecidas (com a similaridade), e a aba
  Relacionadas ganha **Código em comum** (N funções), nos dois sentidos. Acha a mesma função
  recompilada, em outra versão ou em outra arquitetura. Reanalisar troca as assinaturas da amostra.
  A amostra apagada de vez (fora da lixeira) sai da base na análise seguinte do Ghidra: a base só é
  aberta dentro do serviço, então a remoção espera na fila até lá (a não ser que outra amostra viva
  tenha o mesmo arquivo).
- **BinDiff na comparação A × B:** cada análise grava também o `.BinExport` (BinExport, Apache-2.0,
  compilado no build para este Ghidra) ao lado do projeto. Com as duas amostras analisadas, a
  comparação ganha **Funções (BinDiff)**: similaridade geral, quantas iguais, alteradas e só de um
  lado, e a lista das alteradas com a similaridade; o clique abre o pseudo-C dos dois lados. O
  BinDiff 8 (Apache-2.0) roda no serviço `ghidra`.

## Regras YARA

### Pacotes de regras

O DeepLook já vem com regras de fontes confiáveis, em `apps/api/rules`, sem baixar nada ao subir:

| Pacote | Autor | Licença | Situação |
|---|---|---|---|
| ReversingLabs (310 conjuntos) | ReversingLabs | MIT | ligado |
| bartblaze (89, sem a pasta `generic`) | bartblaze | MIT | ligado |
| signature-base (752) | Florian Roth (Neo23x0) | DRL 1.1 | desligado |
| ESET (24 arquivos, uma pasta por campanha) | ESET Research | BSD-2-Clause | desligado |
| Volexity (26 arquivos, um por artigo do blog) | Volexity | BSD-2-Clause | desligado |

- **Ligar e desligar:** em **Administração > Configurações**. Desligar não apaga nada; as regras só
  saem da varredura dos próximos arquivos.
- **Instalação:** cada pacote instala uma vez, ao subir ou ao ligar. O que for desativado ou excluído
  na tela Regras YARA não volta sozinho.
- **Regra de pacote não se edita:** para mudar, escreva uma regra da equipe.
- **Autoria:** a ficha mostra o autor e o pacote de cada detecção. A DRL 1.1 exige isso.
- **Variáveis das regras:** `filename`, `extension` e `filetype` vêm da amostra. `filepath` e `owner`
  ficam vazios, porque um envio não tem pasta nem dono: regra que exige um caminho não dispara. As
  regras `Suspicious_Size_*` ficam ignoradas, porque marcam arquivos legítimos do Windows. Regras da
  equipe também podem usar essas variáveis.
- **Atualização automática:** ligada por padrão, em **Administração > Configurações**. Toda semana a API
  procura no GitHub (`api.github.com` e `codeload.github.com`) a versão mais nova com pelo menos 7 dias
  dos pacotes ligados. Sem internet, nada muda.
  - **Entra sozinho** o que passa nos filtros: licença idêntica; até 20% de conjuntos alterados ou
    removidos; nenhuma regra nova disparando nas 100 amostras recentes com veredito Limpo; compilação até
    2x mais lenta. Arquivo que não compila fica de fora.
  - **Fica retido** para um admin aprovar ou descartar o que não passa, com o motivo na tela.
  - **Voltar a versão:** a última aplicada volta com um clique, e aquela versão não é reaplicada sozinha.
  - **Respeita as escolhas:** regra desativada continua desativada, e regra excluída não volta.
- **Versão de fábrica:** `node scripts/vendor-yara-packs.mjs <pasta com os clones> [id do pacote...]`
  atualiza a cópia em `apps/api/rules`, usada só nas instalações novas. Com ids, só esses pacotes são
  copiados de novo, e os outros ficam como estão no `packs.json`. ESET e Volexity guardam as regras em
  pastas espalhadas pela raiz do repositório, então a pasta de origem deles é o repositório inteiro.
- **YARA Forge (opcional, no servidor):** o pacote core do [YARA Forge](https://github.com/YARAHQ/yara-forge)
  junta regras de dezenas de repositórios, filtradas por qualidade e pontuação. Cada conjunto mantém a
  licença dele (GPL, DRL, MIT, e alguns sem licença declarada), e por isso o pacote não vem no
  repositório: quem quiser roda `node apps/api/scripts/vendor-yara-forge.mjs --tag <release>` (ou com o
  `.zip` baixado). O script separa as regras por repositório de origem, tira os conjuntos que já são
  pacotes dedicados (signature-base, ESET, Volexity, ReversingLabs, bartblaze), deixa só o que compila
  e grava `apps/api/rules/yara-forge/` e `apps/api/rules/local-packs.json`, ambos fora do Git. Depois,
  `docker compose build api` e ligar o pacote em Configurações. Ele não se atualiza sozinho: para
  atualizar, rode o script de novo.
- **Amostras antigas:** os pacotes valem para os próximos arquivos. Para as antigas, use "Aplicar às
  amostras".

### Regras da equipe

Analistas mantêm regras YARA na tela **Regras YARA** (pasta Detecção do navegador). A
API valida e aplica as regras com o **YARA-X** (`@virustotal/yara-x`, WebAssembly, sem
binário nem serviço extra). Regra com erro de sintaxe é recusada na hora, com a linha do
erro, e nunca chega a ser usada.

- **Automático:** cada arquivo enviado passa pelas regras ativas em segundo plano. Regra
  nova vale para os próximos envios; para uma amostra antiga, use "Escanear de novo".
- **Na ficha:** seção **Regras YARA** com as regras que casaram (conjunto, tags,
  descrição, ocorrências); o topo mostra "YARA: ...".
- **Limites:** 10 s por varredura e 100 ocorrências por string; cada conjunto tem até
  64 KB.
- Criar, alterar e excluir regras fica na Auditoria.

## Documentos do Office (oletools)

Cada documento do Office (antigo ou novo) e cada RTF enviado vai, sozinho e em segundo plano, para
o serviço **`oletools`**, que mostra na ficha a seção **Documento (oletools)**. Ela fica ao lado da
análise de documentos que já existia (em TypeScript, no envio), e traz o que aquela não vê:

- **macros VBA** com o código de cada módulo (recolhido) e as palavras-chave suspeitas, com a
  **desofuscação** do olevba (Base64, hexadecimal, `StrReverse`, `Chr()`...);
- o veredito do **MacroRaptor**: macro suspeita quando executa ao abrir **e** grava arquivos ou
  executa programas;
- **macros XLM 4.0** (Excel 4), que muito malware usa justamente porque escapam de quem só olha VBA,
  e **VBA stomping** (o código-fonte não bate com o compilado). O XLM vem **resolvido** pelo
  XLMMacroDeobfuscator (Apache-2.0): as fórmulas emuladas a partir do `Auto_Open`, na ordem de
  execução, com `CHAR`, concatenações e células referenciadas já trocadas pelo valor (no `.xls` e no
  `.xlsm`). `EXEC`, `CALL`, `REGISTER` e as URLs resolvidas viram alertas, e as URLs chegam à
  condição de triagem **indicador em string escondida**;
- **campos DDE**, que executam comandos sem macro;
- **objetos de um RTF**, com destaque para o Equation Editor (CVE-2017-11882);
- os indicadores do **oleid** (cifrado, macros, objetos externos).

Os alertas altos entram na **pontuação de risco**. O serviço segue o isolamento do `capa`: sem
rede nenhuma, raiz somente leitura, sem capacidades e sem root, um contêiner por análise, e a
análise roda num processo filho com tempo-limite (`OLETOOLS_TIMEOUT_S`, padrão 120 s), então um
documento que trave o parser derruba só aquele processo. **Nada do documento é executado.**
Analistas pedem de novo pela seção. Defina `OLETOOLS_TOKEN` (16+ caracteres) no `.env`; com o
valor padrão, a API não sobe em produção. `OLETOOLS_URL=` (vazio) desliga.

### QR code

Phishing por QR code (inclusive boleto) passa pelos filtros de e-mail porque o link não está no
texto. O mesmo serviço lê QR codes (zxing-cpp, com o pdfium para as páginas do PDF), em segundo
plano:

- em toda **imagem** (PNG, JPEG, GIF) e todo **PDF** enviados, inclusive os anexos de um `.eml`, que
  viram amostras;
- no **print da página** de uma amostra de link, a cada captura.

A ficha mostra a seção **QR codes**, com o conteúdo e de onde veio (a imagem, a página do PDF ou o
print). Um endereço entra nos IOCs sugeridos, ganha o botão **Analisar este link** (uma amostra de
link nova, que cita a de origem) e soma na **pontuação de risco**. Os tetos são explícitos: as 5
primeiras páginas do PDF, 40 milhões de pixels por imagem ou página e 20 códigos por amostra. Nada
é executado: o PDF só é renderizado, sem JavaScript.

## Scripts (PowerShell, lote, VBScript, JScript, AutoIt)

Scripts enviados (`.ps1`, `.bat`, `.cmd`, `.vbs`, `.vbe`, `.js`, `.jse`, `.wsf`, `.hta`, `.au3`, ou
reconhecidos pelo conteúdo) ganham a seção **Script** na ficha. Ela mostra as chamadas suspeitas
(com o porquê), as URLs e as **camadas decodificadas**. Nada é executado: tudo é feito sobre o
texto.

- **Codificação:** `-EncodedCommand`, `FromBase64String` (também com GZip/Deflate), `atob`,
  `fromCharCode`, `unescape`, `Chr() & Chr()`, blocos Base64 soltos e listas de bytes.
- **XOR de um byte:** um bloco Base64 ou uma lista de bytes que vira script com uma chave de 1 byte
  (o `-bxor` com chave fixa) aparece como camada, com a chave.
- **Script Encoder** (`#@~^`, `.vbe` e `.jse`): o texto decodificado é a primeira camada.
- **Normalização:** o texto sem a ofuscação que não é codificação vira a camada "normalizada", com
  as técnicas desfeitas no título:
  - PowerShell: crases, concatenação de literais, operador `-f`, `[char]` e `[char[]] -join`,
    `-replace` e `.Replace()`, texto invertido e variáveis atribuídas uma vez com um literal;
  - lote: circunflexos, `set` com `%var%` e `!var!`, as fatias `%var:~a,b%` (também das variáveis
    do Windows, como `%COMSPEC%`) e a troca `%var:x=y%`;
  - VBScript: `Chr()` no meio do texto, `&`, `StrReverse` e `Replace`;
  - JScript: escapes `\x41` e `\u0041`, `+`, `.split('').reverse().join('')` e `.replace()`.

As regras de chamadas suspeitas olham o texto original e as camadas. O achado diz em qual camada
apareceu. Os tetos são de 12 camadas, 5 níveis e 2 MB de texto, e nenhuma regex com retrocesso
quadrático (o fuzz `npm run test:fuzz -- --target deobfuscate` cobre a normalização).

**Shell e Python** (`.sh`, `.bash`, `.py`, ou pelo shebang e pelo jeito do conteúdo), com regras
próprias:
- shell: `curl`/`wget`, `| sh` e `eval`, `chmod +x`, `/dev/tcp` (shell reversa), cron, systemd e
  `rc.local`, apagar histórico e logs, desligar firewall, um binário por arquitetura (botnet de IoT,
  como o Mirai) e minerador. As camadas `echo … | base64 -d`, `$'\x41…'` e `printf '\x41…'` são
  decodificadas;
- Python: `exec`/`eval` de algo decodificado, `marshal.loads`, `subprocess`/`os.system`,
  `urllib`/`requests`, `pty.spawn`/`os.dup2`, shellcode por `ctypes`, PyArmor, dados de navegador e
  carteira, e persistência. As camadas `b64decode` (com `zlib`), `bytes.fromhex` e rot13 são
  decodificadas.

**AutoIt.** O script que sai de um executável compilado com o AutoIt (ver [Identificar e
desempacotar](#identificar-e-desempacotar)) ganha regras próprias, que só valem nele (em outra
linguagem, `Run(` é um nome qualquer):
- `Run`/`ShellExecute`, `InetGet`/`InetRead` e `RegWrite` na chave `Run`;
- `DllCall` de `VirtualAlloc`, `CallWindowProc` e afins (código posto na memória e executado) e o
  `DllStructCreate("byte[...]")` que recebe o shellcode;
- `BinaryToString`/`_Crypt_DecryptData`, `FileInstall` e `#NoTrayIcon`.

O binário `0x...` longo vira camada quando é texto e o achado **PE em binário 0x** quando é um
executável.

## OneNote, HTML smuggling e MSI

Três formatos que escondem a carga dentro de um arquivo de aparência inofensiva. A análise estática
lê os bytes, sem executar nada. Cada carga achada vira **amostra filha**, com a análise completa, e
a seção do formato na ficha diz de onde ela saiu (com o link). Ao abrir, o risco alto aparece no
topo da ficha.
- **OneNote (`.one`)**, reconhecido pelo GUID do cabeçalho: cada objeto anexado
  (`FileDataStoreObject`). As imagens ficam de fora, e o nome sai do tipo (`embutido-2.hta`). Um
  executável ou script anexado é **alto**. Imagem junto do anexo (o "clique duas vezes para ver")
  é **médio**. O `.onepkg` é um CAB, e o `unpack` o abre.
- **HTML e SVG**: literais Base64 longos, `data:` URIs binárias e listas de bytes
  (`new Uint8Array([...])`). O que decodifica para executável, arquivo compactado, documento,
  atalho, imagem de disco ou script vira filha. Com `Blob`, `URL.createObjectURL`,
  `msSaveOrOpenBlob` ou o atributo `download` na página, o alerta é **alto** (HTML smuggling: a
  página monta o arquivo e entrega como download). O JavaScript das tags `<script>` passa pela
  [análise de scripts](#scripts-powershell-lote-vbscript-jscript-autoit).
- **MSI**: as tabelas do instalador (o pool de strings, `_Columns`, `Property`, `CustomAction`,
  `Binary` e `File`), com o produto, o fabricante e a versão. Cada **ação personalizada** aparece
  com o tipo traduzido (DLL ou EXE da tabela Binary, EXE com linha de comando, script embutido...) e
  as flags (como SYSTEM, adiada). Script na ação, ou da tabela Binary, é **alto**. EXE com linha de
  comando suspeita (PowerShell, `cmd /c`, URL...) é **alto**. DLL ou EXE da tabela Binary é
  **médio**. Os itens da tabela Binary, o script embutido numa ação (como `.js` ou `.vbs`) e os CABs
  de mídia viram filhas, e o `unpack` abre o CAB. A linha de comando das ações também entra nos IOCs
  sugeridos.
- **PDF**: cada arquivo anexado (`/EmbeddedFile`) vira filha, com o nome da especificação; executável,
  pacote ou script anexado é **alto**. O JavaScript dos `/JS` (em string ou em stream, também dentro de
  objetos comprimidos em ObjStm) passa pela [análise de scripts](#scripts-powershell-lote-vbscript-jscript-autoit).
  A análise do PDF também aponta `SubmitForm` (envia o formulário para fora), `GoToR`/`GoToE`,
  `ImportData`, `RichMedia`, imagem `JBIG2` e link `javascript:`. O PDF cifrado com a **senha de usuário
  vazia** (abre sem pedir senha, mas a leitura comum vê só bytes cifrados) é decifrado antes: RC4 e
  AES-128 (revisões 2 a 4) e AES-256 (revisão 6). Com senha de verdade, fica como está, com o aviso.
- **Formatos pequenos**, que o Windows abre com um clique e não trazem carga, só o destino ou o
  comando. A seção mostra os destinos, que também vão para os IOCs sugeridos:
  - `.msc` (GrimResource com `res://apds.dll` e script embutido, que passa pela análise de scripts);
  - `.url`/`.website` e `.scf`, com destino ou ícone numa pasta remota, que vaza o hash NTLM;
  - `.library-ms` e `.search-ms`, com pasta remota (WebDAV);
  - `.appinstaller`, que instala um MSIX baixado da URL;
  - `.iqy` (consulta web do Excel) e `.slk` com `EXEC`;
  - `.reg` com chave de inicialização ou de defesa;
  - `.inf` com `RegisterOCXs` (abuso do cmstp), `.sct` (scriptlet) e `.settingcontent-ms`.

  O `.xll`, um PE com `xlAutoOpen`, ganha o alerta alto na análise do executável.
- **Limites:** 40 arquivos e 128 MB por amostra (o resto aparece como "pulado", com o motivo), três
  níveis de aninhamento e arquivos de até 64 MB. Carga cifrada de outro jeito (XOR, Base64 invertido)
  não é decodificada. Com Blob e download na página, o alerta avisa que a carga não foi decodificada.
- **Pontuação de risco:** formato de entrega de risco alto vale 35, e médio, 15. Cada filha tem o
  próprio risco.

## Emulação (Speakeasy)

Todo executável do Windows (PE) que chega vai, em segundo plano, para o serviço `emulate`. Ele roda
o [Speakeasy](https://github.com/mandiant/speakeasy) (Mandiant, MIT) num contêiner sem rede, sem
root, com a raiz somente leitura e um contêiner por análise. O Speakeasy **emula** o programa: nada
roda no processador de verdade, e a rede, o disco e o registro que o programa vê são simulados.
Rodam todos os pontos de entrada (callbacks TLS, o principal e as exportações de uma DLL), dentro de
`EMULATE_RUN_S` (padrão 60 s).

A seção **Emulação (Speakeasy)** mostra:

- as chamadas de API na ordem, com a contagem e os argumentos da primeira chamada;
- a rede que o programa tentou alcançar (DNS, HTTP e sockets);
- os processos criados, a memória escrita em outro processo e as threads remotas (injeção);
- os arquivos gravados (caminho, tamanho e SHA-256), os arquivos e as chaves de registro tocados e as
  strings montadas em memória;
- onde a emulação parou (uma API que o emulador não implementa, uma instrução inválida).

Os alertas (injeção, rede seguida de outro programa, chaves de inicialização, antidepuração, código
gerado em memória) somam na pontuação de risco, e os destinos vão para os IOCs sugeridos. Um
analista também pode emular **qualquer arquivo como shellcode**, escolhendo x86 ou x64. Um programa
que percebe o emulador pode parar cedo: a emulação complementa o sandbox, não o substitui.
- **Memória ao fim da emulação:** as regiões que o programa alocou e escreveu (VirtualAlloc, heap,
  seções mapeadas) são lidas no fim, até 30. Um PE nelas (decifrado ou desempacotado pelo próprio
  programa, copiado cru ou mapeado à mão) é recortado e vira amostra filha, que passa pelo YARA,
  pelo capa e pela extração de configuração do CAPE como qualquer envio. A filha que saiu de uma
  emulação não gera netas.

## Android (APK)

Todo APK que chega vai, em segundo plano, para o serviço `android`
([androguard](https://github.com/androguard/androguard), Apache-2.0, no mesmo isolamento). Ele só
lê o manifesto, os certificados e a tabela de strings dos DEX, e nada do aplicativo roda. A seção
**Android (APK)** mostra:

- o pacote, a versão, o SDK mínimo e o alvo e a atividade principal;
- as permissões (as perigosas em destaque) e os componentes exportados, com as ações;
- os certificados (titular, SHA-256, validade, certificado de depuração) e a assinatura v1/v2/v3;
- as APIs sensíveis (SMS, acessibilidade, administrador do dispositivo, `DexClassLoader`,
  `Runtime.exec`, captura de tela, notificações);
- as URLs, os IPs e os domínios do código, as bibliotecas nativas e as cargas escondidas em
  `assets/`.

Os alertas cobrem as combinações típicas, como acessibilidade com SMS (trojan bancário),
administrador do dispositivo, código carregado em tempo de execução, sobreposição de telas e APK sem
assinatura. Eles somam na pontuação de risco, e os endereços vão para os IOCs sugeridos.

## Configuração de famílias (CAPE)

Todo executável do Windows vai para o serviço `extract`, inclusive as amostras filhas do
desempacotador e as tiradas da memória do sandbox. As regras YARA dele (as do CAPEv2, guardadas em
`apps/extract/rules` num commit fixo) identificam a família, e o extrator **daquela família** do
[CAPE-parsers](https://github.com/CAPESandbox/CAPE-parsers) tira a configuração: C2, chaves,
campanha, mutex e identificador do bot. Os extratores só leem os bytes, cada um com tempo-limite.

A seção **Configuração extraída (CAPE)** mostra as regras que casaram e cada configuração em
tabela. Uma configuração extraída é a identificação mais certa que há: vale +60 na pontuação de
risco (família reconhecida só pela regra vale +35), e os C2 vão para os IOCs sugeridos.

O CAPE-parsers e as regras do CAPEv2 são **GPL-3.0**, por isso ficam dentro do contêiner `extract`,
e a API só conversa com ele por HTTP.

## Código .NET (ILSpy)

Todo executável .NET que chega (até `DOTNET_MAX_MB`, padrão 30 MB) vai, em segundo plano, para o
serviço `dotnet`. Ele roda o [ILSpy](https://github.com/icsharpcode/ILSpy) (`ilspycmd` 11.2, MIT),
o binário nativo, sem o runtime do .NET. O ILSpy só lê o IL e os metadados, e nada é executado. O
contêiner não tem rede nem root, a raiz é somente leitura e há um contêiner por análise. Executáveis
que chegaram antes, ou um PE que a análise estática não reconheceu como .NET, podem ser pedidos por
um analista na seção **Código .NET (ILSpy)** da ficha.
- **Tipos:** o projeto C# que o ILSpy monta, com um arquivo por tipo. A lista tem filtro. O código
  de um tipo abre ao lado, com o número das linhas e as linhas dos achados marcadas. **Baixar o
  projeto (.zip)** traz tudo e fica na auditoria. O código fica no armazenamento
  (`dotnet/<amostra>.json.gz`, até 16 MB de fonte), e não no banco. Ele sai junto com a amostra
  quando ela é excluída. Só quem enviou e os analistas veem o código.
- **Achados**, por regra sobre o C#, com o arquivo e a linha:
  - carga em memória (`Assembly.Load`) e chamada por reflexão;
  - download (`WebClient`, `HttpClient`) e `Process.Start`;
  - chave `Run`, decifra (`RijndaelManaged`, `CreateDecryptor`) e `FromBase64String`;
  - memória de outros processos (`VirtualAlloc`, `WriteProcessMemory`, `CreateRemoteThread`);
  - anti-análise (depurador, VM, sandbox);
  - dados de navegador e carteira, teclas, print da tela, Telegram/Discord e o Defender.
- **Ofuscadores** reconhecidos pelos atributos e nomes: ConfuserEx, .NET Reactor, SmartAssembly,
  Eazfuscator.NET, Babel, Dotfuscator, Agile.NET e Crypto Obfuscator. Sem um nome conhecido, quando
  mais da metade dos nomes é ilegível, o alerta diz isso. O de4dot não entra: está parado e só roda
  no .NET Framework.
- **Recursos embutidos:** a lista, com o tipo e a entropia. Os que são PE ou ZIP viram **amostras
  filhas** (é onde um loader guarda a carga). Um recurso grande e cifrado (64 KB ou mais, entropia
  acima de 7,2) é alerta médio.
- **IOCs:** as URLs do código vão para os IOCs sugeridos.
- **Risco:** como na emulação. Achado alto vale 25, mais 5 por alerta alto a mais (teto 35). Só
  médios (ofuscador, recurso cifrado, anti-análise) valem 10, mais 3 por alerta (teto 16).
- **Status do sistema:** a linha **Descompilação de .NET (ILSpy)**, com a fila e as análises em 24 h.
- O ILSpy sobe à mão (o pacote `ilspycmd.linux-x64` do NuGet, com a versão e o SHA-256 no
  `apps/dotnet/Dockerfile`).

## Código Java (CFR)

Todo JAR e todo `.class` solto que chega (até `JAR_MAX_MB`, padrão 30 MB) vai, em segundo plano,
para o serviço `jar`. Ele roda o [CFR](https://github.com/leibnitz27/cfr) 0.152 (MIT) numa JRE
headless. O CFR só lê o bytecode, e nada é executado. O contêiner não tem rede nem root, a raiz é
somente leitura e há um contêiner por análise. Um ZIP que tenha classes Java pode ser pedido por um
analista na seção **Código Java (CFR)** da ficha.
- **Classes:** o fonte Java que o CFR monta, com um arquivo por classe, visto e baixado como o
  código .NET (mesmas permissões, download na auditoria). O código fica no armazenamento
  (`jar/<amostra>.json.gz`, até 16 MB de fonte), e não no banco, e sai junto com a amostra.
- **Módulo:** classe principal, agente Java (`Premain-Class` / `Agent-Class`), versão do bytecode,
  o `Created-By` do manifesto e o número de classes.
- **Achados**, por regra sobre o Java, com o arquivo e a linha (os `import` são ignorados):
  - início de processo (`Runtime.exec`, `ProcessBuilder`) e carga de classes a partir de bytes ou URL;
  - reflexão, acesso à rede, `Cipher`/`SecretKeySpec`, `Base64`, código nativo e `Unsafe`;
  - motores de script, consultas JNDI (estilo Log4Shell) e desserialização com `ObjectInputStream`;
  - locais de inicialização (persistência), prints de tela e teclas, dados de navegador e carteira;
  - Telegram/Discord, token de sessão do Minecraft (roubo de conta) e antiVM.
- **Ofuscadores:** Allatori, Zelix KlassMaster, Stringer, DashO, Skidfuscator, Paramorphism, Radon e
  Qprotect pelas marcas; nomes curtos no estilo ProGuard (mais da metade das classes com 1 ou 2
  letras); e um alerta de "nomes ilegíveis" para o resto. As classes que o CFR não descompilou por
  completo entram num alerta informativo.
- **Arquivos embutidos:** PE, ELF, Mach-O, ZIP e scripts dentro do JAR viram **amostras filhas**
  (executável escondido num JAR é alerta alto); blobs grandes e cifrados são alerta médio.
- **Limites:** 50 mil entradas e 192 MB de classes descompactadas (contra bomba de descompressão).
- **IOCs:** as URLs do código vão para os IOCs sugeridos.
- **Risco:** os mesmos pesos do código .NET (alto 25 + 5 por extra, teto 35; médio 10 + 3, teto 16).
- **Status do sistema:** a linha **Descompilação de Java (CFR)**, com a fila e as análises em 24 h.
- O CFR é atualizado à mão (o JAR do Maven Central, com a versão e o SHA-256 em
  `apps/jarcfr/Dockerfile`).

## Strings e modelos de ML

O serviço **`ml`** (sem rede, um contêiner por pedido) traz dois modelos, cada um no seu ambiente:

- **Strings unificadas** (StringSifter, Apache-2.0, da Mandiant): na seção **Strings** da amostra
  (só analistas), as strings do arquivo (ASCII e UTF-16, com a posição), as do FLOSS
  (decodificadas, de pilha e "tight") e os literais do código descompilado (.NET, Java, Python),
  com a origem e as categorias (URL, IP, e-mail, caminho, registro, comando, cripto, Base64), na
  ordem do StringSifter: as úteis no alto, o lixo embaixo. Filtro, busca e exportação em texto. Sem
  o serviço, a ordem sai das categorias.
- **EMBER2024** (Apache-2.0): o modelo LightGBM de PE do benchmark, sobre os 2568 atributos do EMBER
  v3, dá a cada PE a probabilidade de ser malicioso. É informativo e fica **fora da pontuação de
  risco** até ser medido com falsos positivos conhecidos (os programas mínimos dos testes saem quase
  todos acima de 95%). O modelo de família não vem: ele só devolve o número da classe, e o mapa
  número → nome da família não é publicado (o EMBER2024 o monta lendo o conjunto de treino inteiro).

## Código Python (pycdc)

O serviço **`pydec`** roda o pycdc e o pycdas (Decompyle++, GPL-3.0, isolados num serviço próprio)
num contêiner sem rede e sem root, com a raiz somente leitura e um contêiner por análise. Todo `.pyc`
e todo PYZ do PyInstaller vão sozinhos para a fila; o desempacotador do PyInstaller entrega o script
de entrada e o PYZ como filhas.

- **PYZ:** os módulos do autor, sem a biblioteca padrão (até 150).
- **O que o pycdc não segue** (comum do Python 3.11 em diante, e laços em algumas versões): o fonte
  parcial vem com o disassembly do pycdas (`<módulo>.pycdas.txt`).
- **PyArmor** é reconhecido e dito: o bytecode real vai cifrado e não descompila. O PYZ cifrado do
  PyInstaller também.
- **Nuitka, py2exe e cx_Freeze** aparecem como aviso na análise do executável: o Nuitka não tem
  bytecode; o do py2exe está no recurso `PYTHONSCRIPT` (que a lista de recursos baixa); o do cx_Freeze
  fica no `library.zip`.
- O fonte fica no armazenamento, como o do .NET e o do Java (por módulo na tela e o projeto em ZIP),
  e passa pela análise de scripts no sabor Python, que vira a análise de scripts da amostra.

## Metadados (ExifTool)

A rota `/metadata` do serviço `oletools` roda o ExifTool (o do Debian, com o `Archive::Zip` para o
Office moderno) em cada documento (Office, RTF, PDF, OneNote), imagem, atalho e ISO que chega.

- **A ficha mostra** os grupos inteiros (EXIF, XMP, PDF, as propriedades do Office, LNK), até 400
  chaves, e no alto o que importa: autores e empresa, ferramentas, datas de criação e de modificação
  e os IDs do XMP.
- **Pivôs na aba Relacionadas:** o autor (e o "modificado por" e a empresa), a ferramenta
  (`Producer`/`CreatorTool` do PDF, `Application` do Office) e o `DocumentID`/`InstanceID`/
  `OriginalDocumentID` do XMP, que liga documentos feitos do mesmo modelo mesmo com outro conteúdo.
  Nomes de instalação padrão (Administrator, Usuário) não ligam nada.
- **Aviso informativo** quando a modificação é anterior à criação (datas editadas ou copiadas de um
  modelo) ou quando há data no futuro.
- O executável fica de fora: a versão e as datas dele já estão na análise estática.

## JavaScript desofuscado (webcrack)

O serviço **`jsdeob`** roda o webcrack 2.16 (MIT) num contêiner sem rede e sem root, com a raiz somente
leitura e um contêiner por análise. Todo `.js` (e todo HTML ou HTA com script) de até `JSDEOB_MAX_MB`
vai sozinho para a fila.

- **O que desfaz:** a ofuscação do obfuscator.io (o vetor de strings escondidas, com Base64 ou RC4, o
  fluxo achatado e as strings partidas), o `eval` embrulhado, a minificação e os bundles do webpack e
  do browserify (com a lista de módulos).
- **Nada da amostra roda no Node:** só os decodificadores de strings, num isolate do V8 (isolated-vm),
  sem acesso a nada e com memória e tempo limitados.
- **Vira camada da análise de scripts:** o código desofuscado entra como camada, e os achados e as URLs
  dele se juntam aos da análise estática. O risco e os IOCs passam a ver o que a ofuscação escondia.
  Pedir de novo refaz a junção, sem empilhar camadas.
- **Status do sistema:** a linha **Desofuscação de JavaScript (webcrack)**.

## Identificar e desempacotar

Todo executável que chega (Windows, Linux, macOS, APK e JAR, e os CABs, até `UNPACK_MAX_MB`) passa pelo
serviço `unpack` em segundo plano:

1. O **[Detect It Easy](https://github.com/horsicq/DIE-engine)** 3.21 (MIT) o identifica pelas
   assinaturas: compilador ("MinGW", "Delphi 10.3"), empacotador ("UPX 4.24", inclusive o UPX
   alterado), protetor ("Themida"), instalador ("NSIS 3.11"), assinatura digital, .NET. A ficha
   mostra a lista, com empacotador e protetor em destaque. É uma pista, não um veredito: o DIE
   também erra (num programa PyInstaller, por exemplo, ele vê "Go").
2. Se um desempacotador o reconhece, ele é desempacotado, e **cada arquivo que sai vira uma
   amostra filha** ("Extraído de:" na ficha), com toda a análise de novo: estática, antivírus, YARA,
   capa e o Ghidra sob demanda. É assim que o capa e o Ghidra veem o código de verdade, e não o
   descompactador do UPX nem o instalador. A filha já sai identificada da mesma rodada e só volta
   para a fila se houver o que desempacotar nela.
3. Se nada desempacota, a ficha diz por quê, com o que o DIE viu: "protegido com Themida: precisa
   de um desempacotador que execute a amostra", "empacotado com MPRESS: nenhum desempacotador
   estático para ele", ou "nada a desempacotar".

As regras de triagem ganham a condição **Detect It Easy detectou** (trecho como `Themida`, `Inno
Setup` ou `Delphi`; vazio = qualquer empacotador ou protetor).

| Desempacotador | Ferramenta | O que sai |
|---|---|---|
| UPX | `upx -d` 4.2 | o executável original (funcionalmente; ver abaixo) |
| AutoIt | autoit-ripper 1.2.0 | o script (`script.au3`, o AutoIt 3.0 em diante e o AutoHotkey antigo) e os arquivos do `FileInstall`, com o nome original |
| PyInstaller | pyinstxtractor 2026.07 | só o script do autor (`.pyc`), sem a biblioteca padrão nem o bootstrap |
| Inno Setup | innoextract 1.9 | os arquivos do instalador (formato até o Inno Setup 6.2) |
| NSIS | 7-Zip 25 | os arquivos e o script do instalador (`[NSIS].nsi`) |
| Arquivo embutido | 7-Zip 25 | o que há no ZIP, 7z, RAR ou CAB anexado ao executável |
| CAB | 7-Zip 25 | o que há num CAB solto (a mídia de um MSI, por exemplo) |

- **Pacotes da web** (ASAR do Electron, extensão do Chrome CRX2/CRX3 e do Firefox XPI): o código
  (JS, HTML, scripts), os binários nativos (`.node`, PE, ELF) e os manifestos viram filhas, com o
  código do próprio app antes das dependências; imagens, estilos e traduções ficam de fora. A ficha
  mostra o manifesto da extensão (permissões, sites, scripts injetados, segundo plano, URL de
  atualização, id do Firefox), com as permissões perigosas em laranja, ou o `package.json` do app.
- **Carving e força bruta de codificação**: quando nenhum desempacotador reconhece o executável (e,
  sozinho, no arquivo sem tipo), o binwalk 3.1 (MIT) procura PE, ELF, ZIP, 7z, RAR, CAB, PDF e OLE
  dentro dele (o PE que vem num recurso, o anexado depois do fim), e cada um vira filha. A força
  bruta tenta XOR, ROL e ADD de 1 byte e XOR de 2 a 4 bytes sobre os primeiros 8 MB: o PE e o ZIP
  codificados viram filhas com a chave no nome (`xor-0x5a_pe_0x309.exe`), e as URLs codificadas vão
  para a ficha, com a chave e a posição, e para a condição de triagem **indicador em string
  escondida**.
- **Desempacotar por emulação** (unipacker 1.0.8, GPL-2.0, instalado na imagem, fora do
  repositório): quando o Detect It Easy aponta ASPack, FSG, MEW, MPRESS, PEtite, PECompact, YZPack ou
  o UPX disfarçado (sem a marca `UPX!`, que o `upx -d` recusa), o stub do empacotador é emulado no
  unicorn até o salto para o programa, e o despejo sai com a tabela de importação refeita. Nada roda
  no processador. Só PE32: o unipacker não emula 64 bits, e o UPX disfarçado de 64 bits segue com o
  motivo na ficha. O teste cobre o UPX disfarçado; os outros empacotadores são comerciais e ficam sem
  amostra no repositório.
- **Magika** (1.1.0, Apache-2.0, do Google): o tipo do arquivo por aprendizado de máquina, com a
  confiança. Além dos executáveis, todo arquivo sem tipo pela assinatura (texto, script, desconhecido)
  de 16 bytes a 10 MB vai à fila só para identificar. Quando o Magika, com 90% ou mais, discorda do
  tipo detectado ou da extensão (o `fatura.pdf` que é PowerShell), a ficha avisa e a condição de
  triagem **Magika identificou** (vazia) casa; com valor, casa o rótulo (`powershell`). No texto que
  a análise estática não reconheceu como script, a análise de scripts roda na linguagem que ele disse.
- **Go** (GoReSym 3.4.1, MIT, da Mandiant): num executável Go, mesmo sem símbolos, a ficha mostra a
  versão do Go, o módulo principal (que vira pivô em Relacionadas: o mesmo projeto liga as variantes),
  as dependências com versão, a configuração do build, as funções do próprio programa (sem a biblioteca
  padrão) e os arquivos-fonte do projeto, que costumam trazer a pasta de quem compilou.
- **Rust** (na análise estática): os crates com versão, o commit do `rustc` e os fontes do projeto,
  tirados dos caminhos que o compilador grava nas mensagens de panic.
- **Nada é executado**: as ferramentas só leem e extraem. Contêiner sem rede, sem root, sem
  capacidades, raiz somente leitura e `/tmp` em memória sem execução; um contêiner por trabalho.
- **Limites**: até `UNPACK_MAX_FILES` arquivos e `UNPACK_MAX_TOTAL_MB` somados por amostra (o resto
  aparece como "ficou de fora", com o motivo), e duas gerações de desempacotamento (um instalador
  com um UPX dentro); dali em diante o arquivo só é identificado.
- **O que não funciona, e a ficha diz**: o UPX disfarçado (com a marca `UPX!` apagada) o 7.1
  reconhece pelo código, mas o `upx` não desempacota sem ela; o Inno Setup 6.3 em diante o
  innoextract 1.9 (o último lançamento) não lê.
- **O UPX desempacotado é o mesmo programa, não o mesmo arquivo**: o `upx -d` zera o checksum e
  refaz a tabela de importação em outra ordem de DLLs. O conjunto de funções é o mesmo, mas o
  imphash muda.
- Amostras enviadas antes: um analista pede **Identificar e desempacotar** na seção da ficha.
- **Novos desempacotadores** entram como um arquivo em `apps/unpack/unpackers/`; o contrato está no
  `README.md` de lá. Os que precisam **executar** a amostra (como a maioria dos de Themida e
  VMProtect) não cabem nesse contêiner: o lugar deles é o sandbox de análise.
- **Desligar:** `UNPACK_URL=` (vazio) no `.env`; o serviço `unpack` pode sair do compose.

# Triagem, relatórios e inteligência

Regras de triagem, pontuação de risco, casos, base de conhecimento, ATT&CK e reputação externa.

[← Voltar ao README](../README.pt-BR.md)

## Regras de triagem

Analistas mantêm na tela **Regras de triagem** (pasta Detecção) regras do tipo "quando a análise
achar X, incluir as tags Y e subir a prioridade para Z". Todas as que casarem valem; nenhuma tira
tag nem baixa prioridade, e cada uma fica no histórico da amostra.

| Condição | Valor | Vale a partir de |
|---|---|---|
| Tipo real, executável disfarçado, macro, script ou documento com risco alto, atalho suspeito | tipo real (só nele) | a chegada |
| Domínio do link, remetente do e-mail, parecido com domínio da empresa | domínio ou endereço | a chegada |
| Regra YARA casou, antivírus detectou | parte do nome (opcional) | o fim da varredura |
| **Assinatura digital não confere** (adulterada ou inválida; a ilegível não conta) | — | a chegada |
| **Executável empacotado** | empacotador, ex.: UPX (opcional) | a chegada |
| **Alerta do executável** | trecho do alerta (vazio = qualquer alerta alto) | a chegada |
| **O capa encontrou a capacidade** | parte do nome (`inject`) ou grupo (`persistence`); vazio = qualquer capacidade de risco | o fim da análise de funções |
| **Técnica ATT&CK (pelo capa)** | código, ex.: `T1055` (vale também para as subtécnicas) | o fim da análise de funções |
| **Indicador em string escondida (FLOSS)** | domínio ou trecho (opcional) | o fim da análise de funções |
| **Detect It Easy detectou** | trecho, ex.: `Themida` (vazio = qualquer empacotador ou protetor) | o fim da identificação |

As regras também rodam de novo quando um analista pede **Analisar de novo** na análise estática.

## Pontuação de risco

Na ficha da amostra, **só para analistas**, a seção **Pontuação de risco** junta o que as análises
já encontraram numa nota de 0 a 100, com a lista dos motivos e o peso de cada um. É uma sugestão
para a triagem: **quem dá o veredito continua sendo o analista**, e nada muda sozinho na amostra.

| Origem | Motivo | Peso |
|---|---|---|
| Antivírus | o ClamAV detectou | +60 |
| Reputação externa | malicioso em algum serviço · suspeito · limpo | +60 · +25 · −10 |
| YARA | conjuntos de regras que casaram | +35, mais 5 por conjunto além do primeiro (teto 50) |
| Script | risco alto · médio | +35 · +15 |
| Documento | risco alto · contém macros · risco médio | +35 · +15 · +10 |
| Formato de entrega (OneNote, HTML, MSI) | carga escondida · arquivo embutido suspeito | +35 · +15 |
| Domínio parecido | imita um domínio da empresa | +35 |
| Tipo do arquivo | executável ou script disfarçado com outra extensão | +30 |
| Atalho | `.lnk` com alertas | +25 |
| Executável | alertas altos · médios | +12 cada (teto 30) · +4 cada (teto 12) |
| Assinatura | não confere · válida | +20 · −15 |
| Análise de funções | grupos de capacidades de risco do capa · indicadores em strings ofuscadas | +6 por grupo (teto 30) · +10 |
| Empacotamento | empacotado ou protegido | +10 |
| Sigma (sandbox) | regras que casaram nos processos da amostra: crítico · alto · médio | +40 · +30 · +15, mais 5 por regra a mais (teto 50) |
| Emulação | alertas altos · só médios | +25, mais 5 por alerta a mais (teto 35) · +10, mais 3 por alerta a mais (teto 16) |
| .NET | alertas altos · só médios | +25, mais 5 por alerta a mais (teto 35) · +10, mais 3 por alerta a mais (teto 16) |
| Android | alertas altos · só médios | +30, mais 5 por alerta a mais (teto 40) · +10, mais 3 por alerta a mais (teto 20) |
| Configuração | configuração da família extraída · família reconhecida só pela regra do CAPE | +60 · +35 |
| Canais de exfiltração | canal com credencial · túnel ou webhook sem credencial | +30, mais 5 por tipo a mais (teto 40) · +10 |
| LOLDrivers | driver malicioso · vulnerável | +60 · +40 |
| LOLRMM | ferramenta de acesso remoto entregue dentro de outro arquivo | +25 |
| Binários do sistema | abuso de LOLBin | +15, mais 5 por binário a mais (teto 25) |

- **Sugestão:** a partir de 70, *Malicioso*; de 35 a 69, *Suspeito*; abaixo disso, nenhuma.
- **Nunca sugere "limpo":** a nota só soma evidência de que a amostra é ruim. Nota baixa quer dizer
  que nada foi detectado, não que a amostra é segura, e a tela diz isso.
- **Cada origem tem teto**, para vinte alertas da mesma análise não valerem mais do que um
  antivírus e uma regra YARA juntos. A reputação conta uma vez, pelo pior veredito.
- **Análises em andamento** aparecem no aviso, e a nota se atualiza sozinha quando terminam.
- Os pesos são fixos (`apps/api/src/lib/risk-score.ts`). Para agir sobre os mesmos sinais de forma
  automática (tags, prioridade), use as **regras de triagem** acima.

---

## Rascunho do relatório por IA (opcional)

Desligado por padrão. Com `LLM_PROVIDER`, o editor de **relatório novo** ganha o botão **Rascunho por
IA**. Ele preenche o resumo, os achados, os IOCs, o veredito sugerido e as técnicas ATT&CK a partir
do que as análises já disseram. Uma faixa avisa que o texto foi gerado, e **nada é salvo nem
publicado sozinho**: o analista revisa e salva.

- **`LLM_PROVIDER=anthropic`:** a API da Anthropic, pelo SDK oficial, com `LLM_API_KEY` (aceita
  `_FILE`). O modelo padrão é o `claude-opus-5-5`, com saída estruturada (JSON Schema) e esforço
  `medium`. Com os modelos que aceitam, o fallback do servidor (`fallbacks: "default"`) fica ligado,
  porque texto sobre malware às vezes cai no classificador de segurança.
- **`LLM_PROVIDER=openai`:** qualquer servidor compatível com `/v1/chat/completions`, com `LLM_URL`
  (ex.: `http://ollama:11434/v1`) e `LLM_MODEL`. É o caminho para quem quer que nada saia da casa.
- **O que vai para o modelo:** só um JSON com o que as análises produziram: os motivos da pontuação
  de risco, o YARA, o capa e o ATT&CK, os alertas (documento, script, emulação, APK), a configuração
  de famílias, as detecções Sigma da amostra e os IOCs candidatos. **Nunca** vão o arquivo, a
  memória, os prints ou os relatórios de outros analistas. O **Status do sistema** diz o provedor, o
  modelo e o destino.
- **Controles:**
  - as técnicas que não existem no ATT&CK embutido saem, e a tela avisa;
  - há um limite por analista (`LLM_DAILY_LIMIT`, padrão 30 em 24 h);
  - cada pedido entra na auditoria com o modelo e o destino;
  - recusa, tempo esgotado e resposta fora do formato aparecem com o motivo.

## Casos

Analistas agrupam amostras da mesma campanha em **casos** (`CASO-0001`), pela ficha
("Mais ▾ > Adicionar a caso…") ou pelas amostras marcadas na lista. O caso tem status,
responsável, as amostras com os relatórios publicados delas e uma linha do tempo com
comentários. Uma amostra pode estar em vários casos; um caso nunca fica vazio.

### Pacote STIX do caso

Para levar um caso inteiro a outro DeepLook, a um TIP ou a um parceiro, e para trazer o de lá:

- **Exportar > Pacote do caso (STIX 2.1):** os indicadores (os mesmos da exportação de IOCs), as
  amostras como observáveis (arquivo pelo SHA-256, link pela URL), as técnicas ATT&CK dos
  relatórios publicados, cada relatório publicado como nota presa à amostra e um `report` do caso
  apontando para tudo. Rascunhos e relatórios em revisão não saem.
- **Exportar > Importar pacote STIX…:** escolha o arquivo e veja, antes de confirmar, o que
  acontece com cada link e cada arquivo do pacote:
  - **link** vira amostra nova do caso (até 50 por importação), ou entra a amostra que já existe
    com o mesmo link; as novas passam pelo caminho normal de um envio (reputação, regras de
    triagem, atribuição, avisos de quem segue o indicador);
  - **arquivo** só entra se o mesmo SHA-256 já foi enviado ao DeepLook, porque o pacote não traz
    o arquivo;
  - domínios, IPs e e-mails do pacote só são contados: para segui-los, use **Importar
    indicadores**.

  O resumo do que entrou e do que ficou de fora vai para a linha do tempo do caso. Importar o
  mesmo pacote de novo não duplica nada; caso encerrado não importa.

## E-mail suspeito (.eml)

Envie o `.eml` de um phishing como arquivo comum. A ficha mostra a seção **E-mail**:
remetente, Responder para, destinatários, SPF/DKIM/DMARC, o caminho dos servidores, os
links (só como texto) e o corpo em texto; o HTML nunca é exibido. Cada anexo vira uma
amostra própria ("Anexo de: …"), com antivírus, reputação e YARA. A leitura usa a
`postal-mime` (sem dependências).

**Anexo cifrado:** o golpe manda o anexo com senha para o filtro não abrir, e a senha vai no corpo
("senha: 1234", "Password - X"). As senhas citadas no corpo e no assunto (mais `infected`, `malware`,
`virus`, `1234`...) abrem o **ZIP com senha** anexado, cujo conteúdo vira amostra filha (a senha que
abriu aparece no anexo), e o **Office cifrado**: o serviço `oletools` tenta a `VelvetSweatshop` (a que
o Excel usa sem perguntar) e essas senhas com o `msoffcrypto`. O documento decifrado vira amostra filha,
com a análise inteira. O **7z e o RAR com senha** (inclusive com os nomes cifrados) vão para o serviço
`unpack` com as mesmas senhas; o 7-Zip tenta uma a uma, e o que abrir vira amostra filha, com a senha
na nota. As senhas não ficam guardadas depois do trabalho.

O **`.msg` do Outlook** (o "Encaminhar como anexo", comum nos relatos de empresa) também entra, pelo
nome ou pelo conteúdo. Os cabeçalhos de transporte que ele guarda passam pelo mesmo leitor do `.eml`
(remetente, SPF/DKIM/DMARC, saltos e links), e os anexos viram amostras, inclusive os de um e-mail
anexado dentro dele. Sem cabeçalhos (rascunho salvo), os campos vêm das propriedades do Outlook.

## Base de conhecimento

Artigos em Markdown sobre famílias de malware, golpes, técnicas e procedimentos
(**Base de conhecimento**, no topo do navegador). Todos leem; analistas e admins escrevem,
com pré-visualização. Os relatórios citam artigos, e cada artigo lista os relatórios
publicados que o citam. O Markdown é desenhado sem HTML, e URLs soltas não viram link.

## MITRE ATT&CK

Os relatórios podem citar técnicas do **MITRE ATT&CK** (Enterprise v20.0), por código ou
nome. As técnicas viram links e filtro (`?attack=T1566`) nas listas e aparecem no Painel
("mais vistas"). A lista vem embutida em `apps/api/src/lib/attack-enterprise.json`,
extraída de [mitre-attack/attack-stix-data](https://github.com/mitre-attack/attack-stix-data);
nada é consultado fora. Para atualizar a versão, troque o arquivo e publique a API.

ATT&CK® é marca registrada da The MITRE Corporation; o conteúdo é © MITRE e usado conforme
os [termos de uso do ATT&CK](https://attack.mitre.org/resources/legal-and-branding/terms-of-use/).

## Reputação externa

Com as chaves no `.env`, cada amostra enviada é consultada **automaticamente** nos serviços
ligados, em segundo plano, sem atrasar o envio. O resultado aparece na seção **Reputação
externa** da ficha e num resumo no topo, por exemplo "malicioso em 2 de 3 serviços".

| Indicador | Serviços |
|---|---|
| Arquivo: **só o SHA-256** | VirusTotal, MalwareBazaar, ThreatFox, YARAify, hashlookup (CIRCL), Triage |
| Link: **só o domínio** | VirusTotal, URLhaus, ThreatFox |
| Link cujo host é um IP | VirusTotal, URLhaus, ThreatFox, AbuseIPDB, InternetDB (Shodan) |

- **Família por consenso** (no VirusTotal): os rótulos dos antivírus passam pelo
  [AVclass](https://github.com/malicialab/avclass) (MIT), que tira os genéricos ("Trojan", "Generic",
  "Agent"), troca os apelidos pelo nome da família ("Agensla" → agenttesla) e só aceita o que dois ou
  mais antivírus dizem. A família aparece no resumo do VirusTotal ("família agenttesla (5 antivírus)").
  Os dados ficam em `apps/api/src/lib/avclass.json` e são atualizados por
  `node apps/api/scripts/vendor-avclass.mjs <pasta avclass/data>`.
- **YARAify** (abuse.ch, a mesma `ABUSECH_AUTH_KEY`): as regras YARA públicas e o ClamAV que rodaram
  sobre a amostra lá, inclusive sobre o que o desempacotador deles tirou dela. ClamAV é malicioso;
  regra sozinha, suspeito.
- **hashlookup** (CIRCL, sem chave, liga com `HASHLOOKUP_ENABLED=true`): o arquivo está num conjunto de
  arquivos conhecidos (NSRL, pacotes de distribuições). Conta como reputação limpa, −10 no risco, e
  separa o arquivo legítimo que sai de um instalador.
- **InternetDB** (Shodan, sem chave, liga com `INTERNETDB_ENABLED=true`): portas abertas, tags e CVEs do
  IP, atualizado por semana. É informação; a tag `c2` ou `malware` da Shodan vira suspeito.
- **Triage** (Recorded Future, com a `TRIAGE_API_KEY`, gratuita em tria.ge): a amostra já analisada no
  sandbox público deles, com a nota de 1 a 10 (8 ou mais é malicioso; 6 e 7, suspeito), a família e as
  tags da análise mais recente, e o link para ela. O UnpacMe e o InQuest Labs ficaram de fora: não deu
  para conferir o formato das respostas deles (documentação inacessível e sem cliente oficial atual).

- **O que sai do servidor:** só o indicador. O arquivo nunca sai, nem a URL completa (com
  caminho, e-mail ou token da vítima).
- **Cache de 24 h** por serviço e indicador; analistas têm "Consultar de novo".
- **Limites:** o VirusTotal gratuito permite 4 consultas por minuto, e a fila respeita
  isso (envios em lote esperam a vez). A API pública dele é só para uso não comercial.
- **Falhas** (chave recusada, limite, tempo esgotado) aparecem na linha do serviço e em
  Status do sistema.
- **Atenção:** mesmo só o hash revela a terceiros que a amostra está sendo analisada.

### Enriquecimento de links

Na mesma seção, os links ganham três consultas que não são de reputação, e sim de contexto. Também
só o domínio (ou o IP) sai, nunca a URL:

| Linha | O que mostra | Liga com |
|---|---|---|
| **Registro (RDAP)** | quando o domínio foi registrado, o registrador e o vencimento (para IP: a faixa, o dono e o país). Consulta o servidor RDAP do próprio registro do TLD, achado pela lista pública da IANA, sem intermediário, e pelo domínio registrável (`login.banco.com.br` → `banco.com.br`) | `RDAP_ENABLED=true` |
| **Certificados (crt.sh)** | quantos certificados públicos o host teve, o primeiro e o último, e as autoridades (Certificate Transparency) | `CT_ENABLED=true` |
| **DNS passivo (VirusTotal)** | para que IPs o domínio apontou (ou que domínios apontaram para o IP) | a `VT_API_KEY`; `PASSIVE_DNS_ENABLED=false` desliga |

- **Desligados por padrão** os dois que não pedem chave: sem a opção no `.env`, nenhum domínio sai
  para um serviço que você não escolheu. O DNS passivo usa o VirusTotal, que já recebe o domínio,
  e divide a cota e a fila dele (4 consultas por minuto no plano gratuito).
- **Resultado informativo** (cinza): dados, sem veredito. Duas exceções viram **Suspeito**, e
  entram na pontuação de risco: domínio registrado há menos de 30 dias e primeiro certificado
  do host há menos de 14 dias, os sinais clássicos de página de phishing recém-montada.
- **Cache de 24 h**, "Consultar de novo" e falhas na linha, como os outros serviços. O crt.sh é
  um serviço comunitário e às vezes lento ou fora do ar: a consulta tem 20 s, e a falha não
  atrapalha as outras.

# Operação e segurança

Backup, integridade, auditoria, Cloudflare Tunnel, monitoramento, alertas e avisos de segurança.

[← Voltar ao README](../README.pt-BR.md)

## Backup e restauração

Em **Administração > Backup** (só admin), **Gerar backup** monta em segundo plano um ZIP
com:
- o banco (`pg_dump`, formato custom);
- os arquivos do MinIO: evidências, capturas e, se marcado, os arquivos das amostras;
- um `manifest.json` com versão, data, contagens e o SHA-256 de cada parte;
- um `LEIA-ME-RESTAURACAO.txt`.

Funcionamento:
- Um backup por vez. A tela mostra a etapa e o progresso, e **Baixar** aparece quando
  termina.
- O ZIP fica até vencer (`BACKUP_RETENTION_DAYS`, padrão 7 dias): na **pasta de backup**, se
  `BACKUP_DIR` estiver definido (abaixo), ou no bucket (`backups/`), no mesmo disco dos dados.
- Só baixa com admin logado (token de API não serve).
- **Senha do ZIP:** informada ao gerar (12 caracteres ou mais), em AES-256 no padrão WinZip,
  que o **7-Zip** abre (o `unzip` comum não). Ela não fica guardada: sem ela, o backup não abre.
  Os nomes dos arquivos dentro do ZIP não são cifrados. Exportar sem senha exige marcar a opção
  e confirmar.
- Gerar, baixar e excluir vão para a Auditoria.

> **Com os arquivos das amostras, o ZIP contém malware real.** Guarde-o como as amostras.
> O manifesto diz o que entrou (`containsMalware`).

### Backup agendado

Em **Administração > Backup**, a seção **Backup agendado** liga a geração automática: dias da
semana (todos os dias é marcar os sete) ou um dia do mês (1 a 28), e o horário. O horário vale
no fuso do navegador de quem salvou. Um calendário com este mês e o próximo marca os dias e lista
as próximas execuções antes de salvar.

- **Senha:** o ZIP agendado sai sempre com a senha `BACKUP_SCHEDULE_PASSWORD` do `.env` (12+
  caracteres). A da tela não fica guardada, por isso o agendamento usa esta. Sem ela, o
  agendamento não liga; com menos de 12 caracteres, a API não sobe e diz por quê. **Guarde a
  senha fora do servidor**: sem ela, o backup não abre.
- **Conteúdo:** leva os arquivos das amostras (malware), protegidos pela senha.
- **Destino:** o mesmo dos demais. Com `BACKUP_DIR`, vai para a pasta fora do disco (abaixo); sem
  ele, fica no bucket, no mesmo disco dos dados.
- **API fora do ar na hora marcada:** o backup sai uma vez quando ela volta, e o calendário segue.
  Com outro backup em andamento, ele espera e sai no minuto seguinte ao término.
- Na lista, aparece com **Agendado** em "Por"; a mudança do agendamento vai para a Auditoria.
- **Quando algo dá errado, avisa.** Com o agendamento ligado, a verificação **Backup** da página
  de status fica em **erro** (vermelho) quando:
  - o último agendado falhou;
  - passou a hora marcada (com 6 h de folga) sem nenhum backup pronto;
  - a pasta de backup tem problema;
  - falta a senha.

  A aba Backup mostra o mesmo motivo. Um monitor com o token de status e `?strict=1` recebe
  **503**, então o Uptime Kuma ou o Zabbix avisam sem configuração nova. Horários anteriores a
  ligar o agendamento não contam. Com o agendamento desligado, nada disso vira erro.

### Pasta de backup fora do disco

Sem configuração, o ZIP fica no bucket, e o bucket e o Postgres ficam no mesmo disco
(`./data`): perder o disco perde os dados **e** o backup. Com `BACKUP_DIR` no `.env`, o ZIP é
gravado numa pasta do host, que você aponta para um disco externo ou um NAS montado. **Levar
essa pasta para fora do disco é responsabilidade de quem configura o ambiente**; o DeepLook
só grava nela.

```bash
sudo mkdir -p /mnt/externo/deeplook
sudo touch /mnt/externo/deeplook/.deeplook-backups   # a marca: veja abaixo
sudo chown -R 1000:1000 /mnt/externo/deeplook         # a API roda como uid 1000
echo 'BACKUP_DIR=/mnt/externo/deeplook' >> .env
docker compose up -d                                  # recria a API com a pasta montada
```

- **A marca `.deeplook-backups`:** com o disco desmontado, o ponto de montagem vira uma pasta
  vazia **no disco principal**, e o backup seria gravado ali sem ninguém perceber. Sem a marca
  na pasta, a API recusa gravar e diz por quê, na aba Backup e na página de status
  (**Backup**).
- **No disco:** `deeplook-backup-AAAA-MM-DD-<id>.zip` e um `.sha256` ao lado, para conferir uma
  cópia com `sha256sum -c`. Os dois só são legíveis pelo uid 1000. O ZIP é montado com nome
  provisório (`.<nome>.partial`) e renomeado no fim, então quem sincroniza a pasta nunca copia
  um ZIP pela metade (exclua `*.partial` do `rsync`).
- **Vencimento e exclusão** apagam da pasta só o ZIP e o `.sha256` que a API gravou. O resto
  da pasta (cópias suas, outros arquivos) não é tocado.
- **Backups anteriores** à configuração continuam no bucket e baixando normalmente até vencer.
- Arquivo sumido da pasta (disco desmontado, movido) faz **Baixar** responder com o motivo, em
  vez de erro.

Para restaurar, use o `scripts/restore.sh`. Ele roda na imagem da API (no host só é preciso o
Docker), pede a senha do ZIP (ou lê `RESTORE_PASSWORD`) e sempre confere o ZIP inteiro com o
`manifest.json` antes de escrever qualquer coisa:

```bash
scripts/restore.sh deeplook-backup-AAAA-MM-DD-xxxxxx.zip --check       # só confere; não muda nada
scripts/restore.sh deeplook-backup-AAAA-MM-DD-xxxxxx.zip --rehearsal   # ensaio (abaixo)
scripts/restore.sh deeplook-backup-AAAA-MM-DD-xxxxxx.zip               # restaura nesta instalação
```

- **`--check`:** abre o ZIP e confere o tamanho e o SHA-256 de cada arquivo. ZIP adulterado,
  truncado ou com a senha errada é recusado com o motivo.
- **`--rehearsal` (ensaio):** restaura num banco e num bucket temporários, compara as contagens
  de amostras, relatórios, usuários e casos com as do manifesto e apaga os dois. Prova que o
  backup volta sem tocar na instalação, e pode rodar com o DeepLook no ar. Vale repetir de tempos
  em tempos: backup que nunca foi restaurado é uma suposição.
- **Sem opção:** para a API e o web, substitui o banco (numa transação só: se falhar no meio, o
  banco fica como estava) e devolve os arquivos ao bucket. Pede confirmação; numa instalação que
  já tem amostras, exige `--force`. Depois, `docker compose up -d`: as migrações mais novas
  rodam sozinhas.
- O ZIP precisa ser legível pelo usuário da API (uid 1000), como os que ela grava na pasta de
  backup.

À mão, sem o script, o `LEIA-ME-RESTAURACAO.txt` de dentro do ZIP traz o passo a passo com
`7z`, `pg_restore` e `mc`.

- **Chave de dados:** use a mesma da instalação de origem, porque ela não vai no ZIP: o
  `DATA_KEY` ou, se a origem não o tinha, o `SESSION_SECRET`. Com outra, os 2FA ativados param
  de funcionar (só os códigos de recuperação valem).
- **Backup sem as amostras:** as fichas voltam, mas os arquivos não. Baixar responde "arquivo
  não está no armazenamento"; a análise já feita continua na ficha.

## Integridade dos arquivos

Cada arquivo guardado tem de ter o SHA-256 (e o tamanho) que a ficha gravou no envio. Isso
pega corrupção silenciosa do armazenamento e adulteração do bucket por fora da API.

- **No download:** o SHA-256 é calculado enquanto os bytes saem, sem ler o arquivo duas vezes.
  O arquivo é **entregue de qualquer jeito** (recusar tiraria do analista a única cópia que
  resta); o que muda é o registro.
- **Divergência:** a amostra fica marcada, a ficha mostra um aviso vermelho (e o campo
  **Integridade**, em Detalhes, a data da última conferência), a **Auditoria** registra
  *Arquivo divergente do SHA-256 da ficha* com o hash esperado e o calculado, e os downloads
  seguintes saem com o cabeçalho `X-DeepLook-Integrity: mismatch`. A auditoria só sai na
  *mudança* de estado: conferir de novo o mesmo arquivo estragado não enche a trilha.
- **Download interrompido** no meio não tem veredito e não marca nada.
- **Verificação periódica:** em segundo plano, o servidor lê as amostras e confere o SHA-256,
  começando pelas nunca conferidas e seguindo pelas conferidas há mais tempo, até gastar o
  orçamento da rodada. Pega a corrupção sem esperar alguém baixar. Um objeto que **sumiu** do
  bucket também é marcado. Falha de leitura (MinIO fora) não marca ninguém.
- **Voltou a conferir** (o objeto foi restaurado): a marca sai e a Auditoria registra.
- **O que fazer com uma amostra marcada:** restaurar o objeto do backup (o ZIP traz o SHA-256
  de cada arquivo) ou reenviar a amostra; o scrub e o próximo download limpam a marca.
- **Status:** a verificação *Integridade dos arquivos* fica laranja com amostras divergentes e
  aparece no status por token (`/api/status`).
- Ajuste com `INTEGRITY_SCRUB_INTERVAL_MINUTES` (padrão 60; `0` desliga) e
  `INTEGRITY_SCRUB_MAX_MB` (padrão 512 por rodada).

---

## Auditoria com encadeamento de hash

Cada registro da **Auditoria** leva um número de sequência, o hash do registro anterior e o
próprio hash (SHA-256 sobre os campos que não mudam depois de gravados). Quem alterar um
registro direto no banco quebra o hash dele; quem apagar um do meio quebra a sequência.

- **Conferência:** na subida e de hora em hora, a API percorre a cadeia. A aba **Auditoria**
  mostra `Cadeia íntegra` com a ponta (sequência e início do hash) ou um erro com o primeiro
  registro que não confere; o status do sistema (**Auditoria**) fica vermelho, e o
  `/api/status` por token leva o mesmo.
- **Histórico anterior:** os registros de antes desta versão entram na cadeia na primeira subida,
  na ordem em que foram gravados.
- **CSV:** o **Exportar CSV** traz a sequência e o hash de cada registro.
- **Âncoras de fora do banco:** a ponta vai no `manifest.json` de cada backup e no log da API a
  cada conferência. A restauração (`scripts/restore.sh`, inclusive o ensaio) confere a cadeia
  do banco restaurado contra a ponta do manifesto.
- **O que não cobre:** quem controla o banco pode reescrever a cadeia inteira, ou apagar os
  últimos registros, e ela continua coerente por dentro. Só a comparação com uma ponta guardada
  fora (backup levado para outro lugar, log) pega isso. A conferência periódica também acusa se a
  cadeia encolher abaixo da maior ponta que a API já viu desde que subiu.

---

## Cloudflare Tunnel (no host, fora do Docker)

Em produção, com o Tunnel, defina `COOKIE_SECURE=true`. Ao ligar, o cookie muda de nome para
`__Host-dl_session` e quem estava logado entra de novo uma vez. O IP real vem do `CF-Connecting-IP`,
aceito só do gateway da rede `deeplook` (é como o `cloudflared` do host chega pela porta publicada)
e do loopback; de outro container ele é ignorado. Trocou `DEEPLOOK_SUBNET`, ou roda o `cloudflared`
em container? Ajuste `REAL_IP_FROM` no `.env`. Não publique a porta do web em outro endereço além
de `127.0.0.1` sem rever isso (`set_real_ip_from` em `apps/web/nginx.conf`).

O DeepLook publica apenas `127.0.0.1:8080`, então instale o `cloudflared`
oficial no host e aponte o túnel para essa porta:

```bash
# exemplo (ajuste conforme seu SO/gerenciador de pacotes)
cloudflared tunnel login
cloudflared tunnel create deeplook
cloudflared tunnel route dns deeplook deeplook.seu-dominio.com
```

`config.yml` (tipicamente em `/etc/cloudflared/config.yml` ou `~/.cloudflared/config.yml`):

```yaml
tunnel: deeplook
credentials-file: /etc/cloudflared/<UUID>.json
ingress:
  - hostname: deeplook.seu-dominio.com
    service: http://localhost:8080
  - service: http_status:404
```

```bash
cloudflared tunnel run deeplook
# ou instale como serviço:  cloudflared service install
```

Como o tráfego chega por HTTPS até o Cloudflare, defina no `.env`:

```
COOKIE_SECURE=true
```

---

## Monitoramento (Administração › Monitoramento)

Uma aba só para administradores, atualizada a cada 10 s, para ver a carga da operação e parar o que
for preciso. Toda ação vai para a auditoria.

- **Ambientes do sandbox:**
  - **o que mostra:** os ambientes ativos, com quem abriu, a amostra, a fase, desde quando, quanto
    falta para expirar (laranja nos últimos 10 min) e a CPU e a memória de cada VM;
  - **limites:** quantos ambientes estão em uso de `SANDBOX_MAX_ACTIVE` e quem está no limite de
    `SANDBOX_MAX_PER_USER`;
  - **nó do sandbox:** CPU, memória e disco do runner/host;
  - **órfãs:** VMs e ISOs órfãs desta instalação, contadas pela mesma regra da limpeza automática,
    com o botão **Limpar agora**. O template e as VMs sem a etiqueta desta instalação nunca entram;
  - **encerrar** um, os selecionados ou **todos**. "Todos" pede para digitar o número de ambientes.
    O encerramento faz a última coleta de artefatos e apaga a VM. Quem abriu recebe um aviso, com o
    motivo opcional, e a ficha registra "encerrado pela administração".
- **Filas de análise:** capa, Ghidra, desempacotar, oletools, QR, emulação, APK, configuração, .NET,
  Suricata e dump de memória.
  - **cada linha mostra:** pendentes (e as tentativas agendadas), em andamento (e há quanto tempo),
    concluídas e falhas em 24 h, tempo médio e p95, e o serviço no Status do sistema;
  - **Pausar:** a fila para de pegar trabalho novo, e o que está em andamento termina. A pausa
    sobrevive ao reinício da API, e o Status do sistema fica laranja enquanto durar;
  - **Trabalhos:** a lista dos pendentes, em andamento e falhos.
    - **Cancelar** um pendente o deixa como falho, com o motivo "cancelado pela administração".
    - Num trabalho em andamento, a API interrompe o pedido. O serviço percebe a conexão fechada e
      mata a ferramenta em cerca de 1 s. No unpack, que roda dentro do próprio processo, o container
      sai e volta limpo (com `UNPACK_RECYCLE`, o padrão).
    - **Refazer** volta uma falha (ou as das últimas 24 h) para a fila, do zero.
- **Plataforma:**
  - a API: memória, atraso do event loop e reinícios do worker da análise estática;
  - a reavaliação Sigma e as varreduras YARA retroativas;
  - o tamanho do banco e do MinIO (este calculado a cada 15 min).
- **Histórico:** uma amostra por minuto, guardada por 7 dias, com gráficos de 24 h (intervalos de
  15 min) e 7 dias (de 1 h). Mostra os ambientes ativos e o limite, a fila, as análises em andamento,
  concluídas e falhas, a memória da API, o event loop e o nó do sandbox. Também traz o tempo de cada
  fila por dia. Cada gráfico tem a tabela equivalente.

| Método | Rota | Função |
|---|---|---|
| GET | `/api/admin/monitor` | A foto: sandbox, filas e plataforma |
| GET | `/api/admin/monitor/history` | Histórico (`range=24h\|7d`) e tempo das filas por dia |
| POST | `/api/admin/monitor/sandbox/stop` | Encerra ambientes (`{ ids }` ou `{ all: true }`, `reason` opcional) |
| POST | `/api/admin/monitor/sandbox/orphans/sweep` | Limpa agora as VMs e ISOs órfãs desta instalação |
| PATCH | `/api/admin/monitor/queues/:queue` | Pausa ou retoma a fila (`{ paused }`) |
| GET | `/api/admin/monitor/queues/:queue/jobs` | Trabalhos da fila (`state=pending\|running\|failed`, `page`) |
| POST | `/api/admin/monitor/queues/:queue/cancel` | Cancela trabalhos (`{ ids }` ou `{ allPending: true }`) |
| POST | `/api/admin/monitor/queues/:queue/retry` | Refaz falhas (`{ ids }` ou `{ failedSinceHours }`) |

## Log centralizado de alertas

Com `ALERT_LOG_DIR` no `.env`, a API grava em `deeplook-alerts.jsonl`, nessa pasta, uma linha JSON
por alerta, para um coletor (Filebeat, Fluent Bit, rsyslog, Wazuh) levar ao SIEM. Sem a variável,
nada é gravado. Cada linha traz `time`, `level` (`info`, `warn` ou `error`), `code`, `message` (em
português) e `context`:

| `code` | Quando |
|---|---|
| `backup.failed` | um backup (agendado ou pela tela) falhou |
| `status.down` / `status.recovered` | um componente do status do sistema passou a erro / voltou (conferido a cada 5 min) |
| `audit.chain_broken` / `audit.chain_ok` | a cadeia da auditoria quebrou / voltou a conferir (conferida de hora em hora) |
| `integrity.mismatch` | um arquivo guardado não confere com o SHA-256 da ficha (no download ou na conferência periódica) |
| `yara.update_held` | uma atualização de regras YARA ficou retida para aprovação |

O mesmo estado não se repete: um componente fora do ar gera uma linha ao cair e outra ao voltar. O
arquivo é aberto em modo de acréscimo a cada linha, então o `logrotate` (com `create` ou
`copytruncate`) funciona sem reiniciar a API. Falha ao gravar vai só para o log da API.

## Segurança e avisos

- ⚠️ O servidor do DeepLook **nunca executa** as amostras: os serviços de análise só as leem, sem
  rede. Uma amostra só roda dentro do [sandbox de análise](sandbox.pt-BR.md#sandbox-de-análise-qemukvm), uma VM
  descartável do QEMU numa rede isolada, quando um analista o abre. Manuseie arquivos baixados
  em ambiente isolado também.
- O runner QEMU **não tem socket do Docker**, roda como usuário sem root, com raiz somente leitura,
  apenas `/dev/kvm` e o volume `data/qemu`, seccomp do próprio QEMU e uma única rede interna
  (`sandbox`) sem rota para o host. A API é o único cliente; o template nunca é escrito. Um escape
  de QEMU/KVM ainda é risco de host: para produção, rode o runner num **host separado** (ou pelo
  menos num host Docker separado) da API, do banco e do MinIO. Ver o
  [guia do QEMU](qemu.pt-BR.md#8-segurança).
- Os objetos ficam em bucket **privado** no MinIO; o download só ocorre por
  endpoint autenticado da API.
- **"Baixar amostra" entrega um ZIP com a senha `infected`** (cifra ZipCrypto, que o Explorer do
  Windows abre sem instalar nada), para o antivírus da máquina não apagar o arquivo e ninguém
  executá-lo com um clique duplo. A senha é pública: a cifra é só embalagem. O arquivo original
  fica em **Mais ▸ Baixar arquivo original…**, com confirmação. Na API:
  `GET /api/entries/{id}/download?format=zip` (sem `format`, o arquivo cru, como antes). A
  Auditoria registra o formato de cada download.
- O cadastro exige **chave de ativação** gerada por um admin.
- Senhas usam **hash bcrypt**; a sessão usa **cookie httpOnly**. O banco guarda só o SHA-256
  do cookie (como nos tokens de API), então nem o banco nem um backup entregam sessões válidas.
  Com `COOKIE_SECURE=true` o cookie se chama `__Host-dl_session`: outro subdomínio do mesmo
  domínio não consegue gravá-lo nem trocá-lo.
- Pedido que muda alguma coisa vindo de **outro site**, inclusive de outro subdomínio do seu
  domínio, é recusado com 403 (o navegador informa isso em `Sec-Fetch-Site`). O mesmo vale para
  o WebSocket do console. Scripts com token de API não mandam esse cabeçalho e não são afetados.
- A API só aceita conexão da **rede interna `deeplook`** (sub-rede fixa, `DEEPLOOK_SUBNET`) e do
  próprio container. O navegador isolado da captura fica em outra rede e não alcança a API,
  mesmo que uma página maliciosa o comprometa; só o nginx dessa rede informa o IP do cliente.
- A rede da captura é interna e sai só pelo `egress`: um navegador comprometido não chega à
  LAN, ao host nem a um endereço interno, porque não há rota fora do proxy.
- Os logs da API e do nginx guardam o caminho sem a query string, porque a busca e a ficha do
  indicador levam URLs de vítima, com token ou e-mail.
- O `web`, a API, o capture, o egress e os serviços de análise rodam **sem root e sem capacidades**, com o sistema de
  arquivos **somente leitura** e limite de processos. A API grava só no `/tmp`, que é um volume
  em disco (`api-tmp`) e não memória, porque sem `BACKUP_DIR` o ZIP inteiro do backup é montado
  ali. As sobras de um backup ou ISO interrompido são apagadas na subida. A telemetria do Prisma
  CLI está desligada (`CHECKPOINT_DISABLE`). As imagens finais não trazem o `npm`. O nginx não revela a
  versão, manda `Permissions-Policy`, `Cross-Origin-Opener-Policy` e
  `Cross-Origin-Resource-Policy`, e os assets com hash saem com um ano de cache.
- O banco, o MinIO e o ClamAV rodam com `no-new-privileges` e **só as capacidades que o
  entrypoint de cada um precisa** (medidas uma a uma: subir, gravar e reiniciar com os próprios
  dados). O banco fica com `CHOWN`, `DAC_OVERRIDE`, `SETGID` e `SETUID`. O MinIO fica só com
  `DAC_OVERRIDE`. O ClamAV, que lê arquivo malicioso, fica com essas quatro mais `FOWNER`. As
  demais capacidades padrão do Docker, como `NET_RAW`, `MKNOD` e `SYS_CHROOT`, saem.
- O `egress` recusa as 80 portas que o próprio Chromium recusa (SMTP, SSH, IRC, NFS...),
  medidas no navegador da imagem, mesmo que o navegador seja comprometido. Nenhuma outra porta é
  barrada, porque phishing em porta alta precisa ser capturado.
- O `Cross-Origin-Opener-Policy` só vale em origem confiável (HTTPS ou `localhost`), que são os
  dois caminhos de acesso (o Tunnel e a porta em `127.0.0.1`). Por HTTP em outro nome o navegador
  o ignora e escreve um aviso no console, sem efeito funcional.
- A **CSP** só executa script do próprio DeepLook (sem script inline, sem `eval`) e liga o **Trusted
  Types** (`require-trusted-types-for 'script'; trusted-types 'none'`): `innerHTML`, `document.write` e
  afins recusam qualquer string, e nenhuma política pode ser criada para contornar. A interface nunca
  escreve HTML a partir de string (o React monta os elementos), então um script injetado num desses
  pontos é barrado pelo navegador. Navegador sem Trusted Types (Firefox antes do 148, Safari antes do 26)
  ignora as duas diretivas e mantém o resto da CSP. Os cenários de tela e a suíte visual rodam com a CSP
  de produção e reprovam qualquer violação.
- O `includeSubDomains` do HSTS vale para os subdomínios do endereço que serve o DeepLook: use
  um nome dedicado (por exemplo, `deeplook.exemplo`), e não o domínio raiz, se outros
  subdomínios ainda atendem por HTTP.

---

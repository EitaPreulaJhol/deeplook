# Configuração

Todas as variáveis de ambiente.

[← Voltar ao README](../README.pt-BR.md)

## Variáveis de ambiente

| Variável | Descrição | Padrão |
|---|---|---|
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | Credenciais do PostgreSQL. Com a senha padrão (`deeplook` ou a do `.env.example`) a API não sobe em produção; num banco que já existe, troque-a com `ALTER USER` antes de mudar o `.env` ([checklist](implantacao.pt-BR.md)) | `deeplook` |
| `DATA_KEY` | Chave de dados: cifra o segredo do 2FA no banco (32+ caracteres, diferente do `SESSION_SECRET`; guarde com o backup). Vazia, a chave sai do `SESSION_SECRET` | — |
| `DATA_KEY_PREVIOUS` | Só durante a troca do `DATA_KEY`: a chave antiga, para a subida recifrar com a nova | — |
| `SESSION_SECRET` | Segredo para os cookies de sessão (longo e aleatório, mínimo de 32 caracteres em produção); com o valor padrão a API não sobe | — |
| `SESSION_TTL_HOURS` | Validade máxima da sessão (horas), mesmo com uso contínuo | `168` |
| `SESSION_IDLE_MINUTES` | Expira a sessão após N minutos sem atividade do usuário (aviso 2 min antes) | `30` |
| `SLA_WARN_HOURS` | Amostra não concluída há mais de N horas no status atual ganha bolinha laranja (alerta) | `24` |
| `SLA_LATE_HOURS` | Acima de N horas fica vermelha e entra na fila "Atrasadas" | `72` |
| `SLA_P1_HOURS` · `SLA_P2_HOURS` · `SLA_P4_HOURS` | prazos das prioridades P1, P2 e P4 ("alerta/atraso" em horas); o P3 usa `SLA_WARN_HOURS`/`SLA_LATE_HOURS` | `2/4` · `8/24` · `72/120` |
| `SLA_ESCALATE_PRIORITY` | ao entrar em alerta o responsável é avisado (sem responsável, os analistas); ao atrasar, também os admins. `true`: ao atrasar, a prioridade sobe um nível | `false` |
| `REPORT_REVIEW_REQUIRED` | `true`: relatório só é publicado com a aprovação de outro analista (quatro olhos) | `false` |
| `RETENTION_DAYS` | apaga o **arquivo** das amostras concluídas há mais de N dias (ficha, relatórios, IOCs e hash ficam); `0` desliga | `0` |
| `BACKUP_RETENTION_DAYS` | dias até o ZIP do backup (Administração > Backup) expirar e sair do bucket ou da pasta | `7` |
| `BACKUP_PG_DUMP` | comando do `pg_dump` usado no backup (versão 16 ou mais nova; a imagem da API já traz) | `pg_dump` |
| `BACKUP_SCHEDULE_PASSWORD` | senha do ZIP do backup agendado (12+ caracteres; dias e horário na aba Backup). Vazia, o agendamento não liga | — |
| `ALERT_LOG_DIR` | pasta do host do log centralizado de alertas (`deeplook-alerts.jsonl`, uma linha JSON por alerta); precisa ser gravável pelo uid 1000. Vazio: desligado | — |
| `BACKUP_DIR` | pasta do host onde o ZIP do backup é gravado (disco externo, NAS); precisa ser gravável pelo uid 1000 e ter o arquivo `.deeplook-backups`. Vazio: o ZIP fica no bucket, no mesmo disco dos dados | — |
| `INTEGRITY_SCRUB_INTERVAL_MINUTES` | de quantos em quantos minutos o servidor confere o SHA-256 dos arquivos guardados; `0` desliga | `60` |
| `INTEGRITY_SCRUB_MAX_MB` | quanto ler por rodada da conferência periódica (um arquivo maior que isso ainda é conferido, sozinho) | `512` |
| `WEBAUTHN_ORIGIN` · `WEBAUTHN_RP_ID` | passkeys: endereço(s) do DeepLook como o navegador o mostra e o domínio da credencial (vazio: o endereço da própria página e o host dele) | — · — |
| `LDAP_URL` · `LDAP_STARTTLS` · `LDAP_TLS_CA` | login pelo AD (vazio desliga); `ldaps://` ou `ldap://` + StartTLS; PEM da CA que assina o certificado do AD | — · `false` · — |
| `LDAP_BIND_DN` · `LDAP_BIND_PASSWORD` · `LDAP_BASE_DN` | conta de serviço e base da busca | — |
| `LDAP_USER_FILTER` · `LDAP_ATTR_NAME` · `LDAP_ATTR_MAIL` | filtro (`{login}` = o digitado) e atributos de nome e e-mail | padrão do AD · `displayName` · `mail` |
| `LDAP_ANALYST_GROUP` · `LDAP_ADMIN_GROUP` | DNs dos grupos que dão o papel (sem grupo, usuário comum) | — |
| `LDAP_NESTED_GROUPS` | `true`: grupos dentro desses grupos também dão o papel | `false` |
| `PASSWORD_MAX_AGE_DAYS` | validade da senha em dias (admins não expiram); `0` desliga | `90` |
| `VT_API_KEY` | chave do VirusTotal (reputação externa); vazio desliga | — |
| `ABUSECH_AUTH_KEY` | chave da abuse.ch: liga MalwareBazaar, URLhaus e ThreatFox | — |
| `ABUSEIPDB_API_KEY` | chave do AbuseIPDB (IPs) | — |
| `RDAP_ENABLED` | `true`: consulta o registro do domínio (RDAP) dos links; só o domínio sai | `false` |
| `HASHLOOKUP_ENABLED` | `true`: consulta o SHA-256 no hashlookup da CIRCL (arquivo conhecido) | `false` |
| `INTERNETDB_ENABLED` | `true`: consulta o IP dos links no InternetDB da Shodan | `false` |
| `CT_ENABLED` | `true`: consulta os certificados do host no crt.sh (Certificate Transparency) | `false` |
| `PASSIVE_DNS_ENABLED` | `false`: não pede as resoluções do domínio ao VirusTotal (com a `VT_API_KEY`) | `true` |
| `CLAMAV_HOST` | host do `clamd` (serviço `clamav` do compose); vazio desliga o antivírus | `clamav` |
| `CLAMAV_PORT` | porta do `clamd` | `3310` |
| `CAPTURE_URL` | serviço do navegador isolado (captura de página de link); vazio desliga | `http://capture:3100` |
| `CAPTURE_TOKEN` | token compartilhado entre a API e o serviço `capture` (16+ caracteres) | — |
| `CAPA_URL` | serviço de análise de funções (capa e FLOSS); vazio desliga | `http://capa:3200` |
| `CAPA_TOKEN` | token compartilhado entre a API e o serviço `capa` (16+ caracteres) | — |
| `CAPA_MAX_MB` | executáveis maiores não vão para o capa (o serviço tem o mesmo teto) | `32` |
| `CAPA_TIMEOUT_S` / `FLOSS_TIMEOUT_S` | tempo máximo de cada ferramenta, no serviço | `600` / `300` |
| `CAPA_FILE_TIMEOUT_S` | executável do Windows cuja análise de funções não terminou: teto das regras só do nível do arquivo; `0` desliga | `60` |
| `CAPA_REQUEST_TIMEOUT_S` | quanto a API espera uma análise (acima da soma dos três) | `1100` |
| `CAPA_MEM_LIMIT` | memória de cada contêiner `capa` | `3g` |
| `CAPA_WORKERS` | análises do capa ao mesmo tempo (contêineres `capa`; cada um com até `CAPA_MEM_LIMIT`) | `2` |
| `CAPA_REUSE_MAX_MB` | executáveis do Windows até este tamanho: o FLOSS reaproveita a análise do capa em vez de refazê-la (mesmo resultado, mais rápido); `0` desliga | `8` |
| `CAPA_RECYCLE` | um container novo a cada análise; `false` = processo de longa vida | `true` |
| `GHIDRA_URL` | serviço do Ghidra (sob demanda); vazio desliga | `http://ghidra:3300` |
| `GHIDRA_TOKEN` | token compartilhado entre a API e o serviço `ghidra` (16+ caracteres) | — |
| `GHIDRA_MAX_MB` | executáveis maiores não vão para o Ghidra | `32` |
| `GHIDRA_TIMEOUT_S` | teto da análise no serviço (a análise automática para em 70% dele e o resumo ainda sai) | `900` |
| `GHIDRA_REQUEST_TIMEOUT_S` | quanto a API espera uma análise | `1300` |
| `GHIDRA_HEADLESS_MAXMEM` / `GHIDRA_MEM_LIMIT` | heap do Java e memória do contêiner | `3G` / `6g` |
| `GHIDRA_DECOMPILER_MAX_MB` | memória de cada processo do descompilador nativo (até dois, fora o heap); `0` desliga | `1024` |
| `GHIDRA_LIGHT_MB` | executáveis acima disto são analisados sem o analisador de `switch` (mais rápido); `0` desliga | `5` |
| `GHIDRA_RECYCLE` | um container novo a cada análise; `false` = processo de longa vida | `true` |
| `GHIDRA_MAX_PSEUDO_MB` | teto do pseudo-C de todas as funções (código somado), no serviço e na API | `32` |
| `UNPACK_URL` | serviço de desempacotamento; vazio desliga | `http://unpack:3400` |
| `UNPACK_TOKEN` | token compartilhado entre a API e o serviço `unpack` (16+ caracteres) | — |
| `UNPACK_MAX_MB` | executáveis maiores não vão para o desempacotador | `64` |
| `UNPACK_TIMEOUT_S` | tempo máximo de um desempacotador, no serviço | `180` |
| `UNPACK_REQUEST_TIMEOUT_S` | quanto a API espera por um trabalho (acima do `UNPACK_TIMEOUT_S`) | `400` |
| `UNPACK_MAX_FILES` / `UNPACK_MAX_TOTAL_MB` | quantos arquivos (de 1 a 100, o máximo que a API aceita numa resposta; fora disso o serviço ajusta e avisa no log) e quantos MB somados saem de uma amostra | `50` / `256` |
| `UNPACK_MEM_LIMIT` / `UNPACK_RECYCLE` | memória do contêiner; um container novo a cada trabalho | `2g` / `true` |
| `OLETOOLS_URL` | serviço de análise de documentos (oletools); vazio desliga | `http://oletools:3500` |
| `OLETOOLS_TOKEN` | token compartilhado entre a API e o serviço `oletools` (16+ caracteres) | — |
| `OLETOOLS_MAX_MB` | documentos maiores não vão para o oletools | `32` |
| `OLETOOLS_TIMEOUT_S` / `OLETOOLS_MEM_LIMIT` | teto de uma análise e memória do contêiner | `120` / `1g` |
| `OLETOOLS_REQUEST_TIMEOUT_S` | quanto a API espera por uma análise (acima do `OLETOOLS_TIMEOUT_S`) | `300` |
| `OLETOOLS_RECYCLE` | um contêiner novo para cada análise; `false` = processo duradouro | `true` |
| `EMULATE_URL` / `EMULATE_TOKEN` | serviço de emulação (Speakeasy); URL vazia desliga; token com 16+ caracteres | `http://emulate:3600` / — |
| `EMULATE_MAX_MB` / `EMULATE_RUN_S` | maior arquivo emulado e tempo de emulação | `32` / `60` |
| `EMULATE_TIMEOUT_S` / `EMULATE_REQUEST_TIMEOUT_S` / `EMULATE_MEM_LIMIT` | teto de uma análise, espera da API e memória do contêiner | `180` / `300` / `1g` |
| `ANDROID_URL` / `ANDROID_TOKEN` | serviço de APK (androguard); URL vazia desliga | `http://android:3700` / — |
| `ANDROID_MAX_MB` / `ANDROID_TIMEOUT_S` / `ANDROID_MEM_LIMIT` | maior APK, teto de uma análise e memória do contêiner | `100` / `180` / `1g` |
| `EXTRACT_URL` / `EXTRACT_TOKEN` | serviço de configuração e memória (CAPE); URL vazia desliga | `http://extract:3800` / — |
| `EXTRACT_MAX_MB` / `EXTRACT_TIMEOUT_S` / `EXTRACT_MEM_LIMIT` | maior arquivo, teto de uma análise e memória do contêiner | `64` / `300` / `2g` |
| `DOTNET_URL` / `DOTNET_TOKEN` | serviço de descompilação de .NET (ILSpy); URL vazia desliga | `http://dotnet:3900` / — |
| `DOTNET_MAX_MB` / `DOTNET_TIMEOUT_S` / `DOTNET_DECOMPILE_S` / `DOTNET_MEM_LIMIT` | maior assembly, teto de uma análise, teto do ILSpy e memória do contêiner | `30` / `240` / `200` / `2g` |
| `JAR_URL` / `JAR_TOKEN` | serviço de descompilação de Java (CFR); URL vazia desliga | `http://jar:4000` / — |
| `JSDEOB_URL` / `JSDEOB_TOKEN` | serviço de desofuscação de JavaScript (webcrack); URL vazia desliga | `http://jsdeob:4100` / — |
| `PYDEC_URL` / `PYDEC_TOKEN` | serviço de descompilação de Python (pycdc); URL vazia desliga | `http://pydec:4200` / — |
| `ML_URL` / `ML_TOKEN` | serviço de modelos de ML (StringSifter e EMBER2024); URL vazia desliga | `http://ml:4300` / — |
| `JAR_MAX_MB` / `JAR_TIMEOUT_S` / `JAR_DECOMPILE_S` / `JAR_MEM_LIMIT` | maior JAR, teto de uma análise, teto do CFR e memória do contêiner | `30` / `240` / `200` / `2g` |
| `SANDBOX_SCRIPTS` | Registra os scripts como rodaram na VM (PowerShell 4104 e AMSI) | `true` |
| `SANDBOX_GUEST_TIMEOUT_S` | quanto esperar cada comando na VM; aumente num servidor lento | `45` |
| `SANDBOX_REBOOT_DELAY_S` | Reinício do Windows pedido ao abrir: quantos segundos depois da execução | `240` |
| `SANDBOX_NETWORK` | Rede da VM sem escolha do analista: `fake` (internet simulada) ou `isolated` | `fake` |
| `SANDBOX_DROPPED_MAX_FILES` / `SANDBOX_DROPPED_MAX_MB` | arquivos gravados pela amostra, recuperados como amostras filhas: quantos por execução (`0` desliga) e o teto de cada um | `10` / `32` |
| `SANDBOX_MEMDUMP_MAX_MB` / `SANDBOX_MEMDUMP_MAX_PROCESSES` / `SANDBOX_MEMDUMP_DELAY_S` | dump de memória: teto por processo (`0` desliga), processos por captura, espera depois da execução automática | `512` / `4` / `120` |
| `LLM_PROVIDER` | rascunho do relatório por IA: `anthropic`, `openai` (servidor compatível) ou vazio (desligado) | — |
| `LLM_URL` / `LLM_API_KEY` / `LLM_MODEL` | servidor (obrigatório no `openai`), chave (obrigatória no `anthropic`) e modelo (padrão `claude-opus-5-5` no `anthropic`) | — |
| `LLM_TIMEOUT_S` / `LLM_DAILY_LIMIT` | espera do modelo e rascunhos por analista em 24 h | `180` / `30` |
| `COMPOSE_PROFILES` | `netcap` sobe `netcap`/`suricata`; o runner QEMU só precisa do `suricata` | — |
| `MIKROTIK_URL` / `MIKROTIK_USER` / `MIKROTIK_PASSWORD` | Captura opcional RouterOS/TZSP; vazio desliga (não usado pelo runner QEMU) | — |
| `MIKROTIK_VERIFY_TLS` · `MIKROTIK_SNIFFER_INTERFACE` | `true` só se o certificado do CHR for confiável; interface em que o sniffer escuta (vazio: todas) | `false` · — |
| `NETCAP_URL` / `NETCAP_TOKEN` / `NETCAP_STREAM_TARGET` | Captura opcional RouterOS/TZSP: serviço netcap e o `IP:porta` deste host como o CHR o vê (não usado pelo runner QEMU) | — |
| `NETCAP_TZSP_PORT` · `NETCAP_TZSP_BIND` · `NETCAP_TZSP_SOURCES` | porta UDP publicada no host, endereço do host onde ela é publicada (o voltado ao CHR) e os IPs de quem aceitar o TZSP (o do CHR; vazio aceita de todos) | `37008` · `0.0.0.0` · — |
| `NETCAP_MAX_MB` / `NETCAP_TMPFS` | teto do pcap por ambiente e a pasta em memória do serviço | `200` / `1g` |
| `SURICATA_URL` / `SURICATA_TOKEN` | Suricata sobre o pcap (ET Open); vazio: fica só o pcap | — |
| `SURICATA_MAX_MB` / `SURICATA_TIMEOUT_S` | maior pcap lido e teto de uma leitura | `256` / `600` |
| `SURICATA_REQUEST_TIMEOUT_S` | quanto a API espera por uma leitura (acima do `SURICATA_TIMEOUT_S`) | `660` |
| `SURICATA_UPDATE_HOURS` | de quanto em quanto tempo as regras ET Open são baixadas de novo (pelo `egress`) | `24` |
| `SURICATA_MEM_LIMIT` / `SURICATA_RECYCLE` | memória do contêiner; um contêiner novo para cada leitura | `2g` / `true` |
| `CAPTURE_RECYCLE` | um container novo a cada captura; `false` volta ao processo de longa vida, que atende capturas em fila sem trocar | `true` |
| `CAPTURE_CHROMIUM_SANDBOX` | sandbox do próprio Chromium na captura; `false` só como saída de emergência num host sem user namespaces | `true` |
| `CLAMAV_IMAGE` | imagem do contêiner do ClamAV, fixada por tag e digest (como a do Postgres; `node scripts/pin-images.mjs` confere e `--write` atualiza) | `clamav/clamav:1.5@sha256:…` |
| `COOKIE_SECURE` | `true` quando servir somente via HTTPS; o cookie da sessão passa a ser `__Host-dl_session` (quem estava logado entra de novo uma vez) | `false` |
| `CAPTURE_EGRESS_SUBNET` | Sub-rede fixa da rede de saída da captura (`capture-egress`), para o host mandá-la por uma VPN com roteamento por origem (`docs/implantacao.pt-BR.md`, passo 3). Mudar exige `docker compose down` antes do `up` | `172.31.252.0/24` |
| `REAL_IP_FROM` | endereço em que o nginx confia para o IP do cliente (`X-Forwarded-For`): o gateway da `DEEPLOOK_SUBNET`, que é como o cloudflared do host chega. Troque junto com a `DEEPLOOK_SUBNET`, ou ponha o endereço de um cloudflared em contêiner | `172.31.250.1` |
| `DEEPLOOK_SUBNET` | Sub-rede fixa da rede interna `deeplook`, a única de onde a API aceita conexão e o IP do cliente (vira o `TRUSTED_NETWORK` da API). Troque só se colidir com outra rede do host, e rode `docker compose down` antes do `up` para recriar a rede | `172.31.250.0/24` |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `ADMIN_NAME` | Admin semeado no primeiro boot; troca a senha no primeiro acesso. Com a senha padrão, o login dele é recusado em produção | — |
| `ALLOW_INSECURE_DEFAULTS` | `true`: sobe mesmo com `SESSION_SECRET`/`CAPTURE_TOKEN`/`CAPA_TOKEN`/`GHIDRA_TOKEN`/`UNPACK_TOKEN`/`OLETOOLS_TOKEN`/`NETCAP_TOKEN`/`SURICATA_TOKEN` padrão, com a senha padrão do banco ou do MinIO, e aceita o login com a senha padrão do admin (só para demonstração local) | `false` |
| `MAX_UPLOAD_MB` | Tamanho máximo de upload | `200` |
| `MAX_UPLOAD_MEMORY_MB` | soma dos envios em análise na memória. O envio vai para o disco enquanto chega e só entra na memória depois de inteiro; sem espaço, espera a vez por até 30 s e então responde 503 "tente de novo em instantes" | `600` |
| `MAX_UPLOAD_SPOOL_MB` | soma dos envios que estão chegando, em disco (`/tmp` da API); acima, 503. Cada pessoa ocupa no máximo metade (além disso, 429) | `2048` |
| `API_MEM_LIMIT` | limite de memória do container da API | `4g` |
| `API_PIDS_LIMIT` | limite de processos e threads da API (pico medido: 32, com amostra e backup) | `256` |
| `WEB_MEM_LIMIT` | limite de memória do container do web (nginx) | `256m` |
| `LOG_MAX_SIZE` · `LOG_MAX_FILE` | rotação dos logs do Docker, em todos os serviços: tamanho de cada arquivo e quantos ficam | `10m` · `3` |
| `UPLOAD_DAILY_LIMIT` | Envios por usuário comum nas últimas 24 horas (arquivo, link, cada arquivo de um `.zip`); analistas e admins sem limite; `0` desliga | `20` |
| `MINIO_IMAGE` | imagem compatível com o MinIO, fixada por digest (o `.env.example` lista as alternativas) | `pgsty/silo@sha256:…` |
| `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD` | Credenciais do MinIO | `deeplook` |
| `MINIO_CONSOLE_PORT` | Porta (loopback) do console do MinIO no host | `9001` |
| `S3_ENDPOINT` / `S3_REGION` / `S3_BUCKET` | Bucket usado pela API | `http://minio:9000` |
| `S3_FORCE_PATH_STYLE` | bucket no caminho, e não no nome do host (o que o MinIO espera) | `true` |
| `S3_ACCESS_KEY` / `S3_SECRET_KEY` | Credenciais S3 da API | = MinIO root |
| `WEB_PORT` | Porta publicada no host | `8080` |
| `SANDBOX_ENABLED` | Liga o sandbox (VM isolada no runner QEMU) | `false` |
| `SANDBOX_MOCK` | Simula o runner em memória (somente desenvolvimento/testes) | `false` |
| `SANDBOX_CONSOLE_ENABLED` | Habilita o console noVNC (janela dedicada) para o analista | `true` |
| `QEMU_RUNNER_URL` | URL do runner vista pela API | `http://qemu-runner:8006` |
| `QEMU_RUNNER_USER` / `QEMU_RUNNER_PASSWORD` | Credenciais do runner (a API autentica e deriva o ticket VNC) | `deeplook` / — |
| `QEMU_RUNNER_TOKEN` | Token dos endpoints internos de pcap; vazio = a senha | — |
| `QEMU_PROFILE` | Perfil de hardware ativo (`scripts/qemu-template/profiles/<id>.env`) | `dell-precision-5810` |
| `QEMU_NODE` / `QEMU_TEMPLATE_VMID` | Nó lógico e VMID do template na API de controle | `qemu` / `1000` |
| `QEMU_TEMPLATE_PATH` / `QEMU_TEMPLATE_VARS` | Caminhos do template dentro do runner (normalmente definidos pelo bootstrap) | `/var/lib/deeplook/templates/...` |
| `QEMU_TEMPLATE_PATH` / `QEMU_TEMPLATE_VARS` | qcow2 do template e NVRAM OVMF dentro do runner | `/var/lib/deeplook/templates/windows.qcow2` / `.../OVMF_VARS.fd` |
| `QEMU_DATA_DIR` | Pasta do host montada em `/var/lib/deeplook` | `./data/qemu` |
| `QEMU_CPUS` / `QEMU_MEMORY_MB` / `QEMU_RUNNER_MEM_LIMIT` | vCPU, RAM por ambiente e limite de memória do container | `8` / `4096` / `24g` |
| `QEMU_CAPTURE` / `SANDBOX_CAPTURE_MODE` | pcap do filter-dump do QEMU (`auto`, `qemu`, `mikrotik`, `off`) | `true` / `auto` |
| `QEMU_EGRESS_PROXY` | Proxy da **internet real** do sandbox; com `COMPOSE_PROFILES=sandbox-internet`, `http://sandbox-egress:3128` (`docs/qemu.pt-BR.md`, seção 6). Vazio = desligada | vazio |
| `QEMU_EGRESS_DNS` | Servidor DNS da internet real, por TCP e pelo proxy | `1.1.1.1:53` |
| `SANDBOX_EGRESS_SUBNET` | Sub-rede fixa da saída do sandbox, para ir por uma VPN | `172.31.253.0/24` |
| `SANDBOX_EGRESS_BLOCKED_PORTS` | Portas recusadas na saída (e-mail, propagação e força bruta) | ver `docker-compose.yml` |
| `QEMU_ALLOW_EGRESS` | Remove o `restrict=on` do slirp (padrão: guest sem host/LAN/internet) | `false` |
| `QEMU_UEFI` / `QEMU_TPM` | OVMF e swtpm (Windows 11) | `true` / `false` |
| `QEMU_CPU_MODEL` / `QEMU_CPU_FLAGS` / `QEMU_MACHINE` | Opções de CPU e máquina do QEMU | `host` / `-hypervisor,kvm=off` / `q35` |
| `QEMU_MAC_PREFIX` / `QEMU_DISK_MODEL` | OUI do MAC e modelo do disco com aparência real | `B8:2A:72` / `Samsung SSD 870 EVO 500GB` |
| `QEMU_SANDBOX` / `QEMU_SMBIOS` / `QEMU_MAX_ISO_MB` | Seccomp do QEMU, `-smbios` extras (separados por `;`) e teto da ISO | `true` / — / `1024` |
| `SANDBOX_TAG` | Etiqueta das VMs do runner (usada na limpeza) | `deeplook-sandbox` |
| `SANDBOX_TTL_MINUTES` | Tempo de vida do ambiente antes do descarte automático | `60` |
| `SANDBOX_MAX_ACTIVE` / `SANDBOX_MAX_PER_USER` | Limite de ambientes ativos (total / por analista) | `4` / `2` |
| `SANDBOX_MOCK_VNC_URL` | (modo mock) VNC de teste para validar o console | — |
| `SANDBOX_ARTIFACT_INTERVAL_S` / `SANDBOX_ARTIFACT_MAX_SHOTS` | de quantos em quantos segundos coletar o print e a lista de processos (`0` desliga) e quantos prints guardar por ambiente | `60` / `60` |

Console do MinIO (administração, apenas no loopback): http://localhost:9001

### Segredos por arquivo (`NOME_FILE`)

Cada segredo aceita `NOME_FILE` ao lado de `NOME`: o valor sai do arquivo (sem a quebra de linha do
fim) e não aparece no `docker inspect` nem no `docker compose config`. Vale para `DATABASE_URL`,
`SESSION_SECRET`, `DATA_KEY`, `DATA_KEY_PREVIOUS`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`,
`ADMIN_PASSWORD`, `LDAP_BIND_PASSWORD`, `QEMU_RUNNER_PASSWORD`, `MIKROTIK_PASSWORD`,
`BACKUP_SCHEDULE_PASSWORD`, `RESTORE_PASSWORD`, os tokens dos serviços (`CAPTURE_TOKEN`,
`CAPA_TOKEN`, `GHIDRA_TOKEN`, `UNPACK_TOKEN`, `OLETOOLS_TOKEN`, `NETCAP_TOKEN`, `SURICATA_TOKEN`) e
as chaves de reputação. Com os dois definidos, vale o arquivo. O
Postgres e o MinIO já aceitam `POSTGRES_PASSWORD_FILE` e `MINIO_ROOT_PASSWORD_FILE` por conta
própria.

O compose padrão não muda; quem quiser usa um `compose.override.yaml`, por exemplo:

```yaml
services:
  api:
    environment:
      SESSION_SECRET_FILE: /run/secrets/session_secret
    secrets: [session_secret]
secrets:
  session_secret:
    file: ./secrets/session_secret
```

Sem o Swarm, o Docker Compose monta o arquivo do host com o mesmo dono e a mesma permissão, e
ignora `uid`, `gid` e `mode`: o arquivo precisa ser legível pelo usuário do contêiner (a API roda
como `node`, uid 1000). Arquivo que não existe ou vazio impede a subida, com o nome do segredo no
log. A proteção principal continua sendo o `.env` com permissão `600`.

---

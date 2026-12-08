# 🔍 DeepLook

> 🇬🇧 [Read in English](README.md)

Ferramenta self-hosted (homelab) para que amigos e especialistas em segurança
centralizem **amostras de software e links suspeitos** encontrados na web,
com **triagem e relatórios** feitos pelos analistas.
 
Expõe-se à internet via **Cloudflare Tunnel rodando no host (fora do Docker)**.

Créditos especiais ao [Dudu](https://github.com/lluiseduardo-silva) na qual forneceu
meios de validar a aplicação com o Strix. Obrigado ❤️.

## Capturas de tela

<table>
<tr><td width="50%"><img src=".github/screenshots/pt-BR/history.png" alt="Histórico Global: todas as amostras enviadas, com filtros, visões salvas e exportação em CSV"><br><sub>Histórico Global: todas as amostras enviadas, com filtros, visões salvas e exportação em CSV</sub></td><td width="50%"><img src=".github/screenshots/pt-BR/sample-reports.png" alt="Ficha da amostra: o relatório do analista, o veredito e os indicadores reconhecidos"><br><sub>Ficha da amostra: o relatório do analista, o veredito e os indicadores reconhecidos</sub></td></tr>
<tr><td width="50%"><img src=".github/screenshots/pt-BR/sandbox-artifacts.png" alt="Ambiente isolado: processos novos, eventos do Sysmon e a captura de rede com os alertas do Suricata"><br><sub>Ambiente isolado: processos novos, eventos do Sysmon e a captura de rede com os alertas do Suricata</sub></td><td width="50%"><img src=".github/screenshots/pt-BR/case.png" alt="Caso: amostras da mesma campanha, com os relatórios e indicadores delas"><br><sub>Caso: amostras da mesma campanha, com os relatórios e indicadores delas</sub></td></tr>
<tr><td width="50%"><img src=".github/screenshots/pt-BR/management.png" alt="Relatório gerencial: entrada, tempo até concluir, vereditos, técnicas ATT&amp;CK e carga por analista"><br><sub>Relatório gerencial: entrada, tempo até concluir, vereditos, técnicas ATT&amp;CK e carga por analista</sub></td><td width="50%"><img src=".github/screenshots/pt-BR/compare.png" alt="Comparação de amostras: o que duas amostras têm em comum e o que as diferencia"><br><sub>Comparação de amostras: o que duas amostras têm em comum e o que as diferencia</sub></td></tr>
</table>

<sub>Capturas com dados de exemplo, geradas pelo <code>scripts/ui-playwright/readme-shots.mjs</code>.</sub>

---

## Arquitetura

```
                                       Internet
                                          │
                           ┌──────────────▼──────────────┐
                           │ Cloudflare Tunnel (host)    │  fora do Docker, para localhost:8080
                           └──────────────┬──────────────┘
                                          │ 127.0.0.1:8080 (só no loopback)
┌─────────────────────────────────────────▼──────────────────────────── docker compose ──┐
│                                                                                        │
│  ┌─────────┐ /api   ┌───────────────┐  SQL    ┌──────────┐                             │
│  │ web     │───────▶│ api           │────────▶│ db       │  PostgreSQL 16              │
│  │ nginx   │        │ Fastify       │  S3     ├──────────┤                             │
│  │ React   │        │ Prisma        │────────▶│ minio    │  amostras, pcaps e backups  │
│  │         │        │               │ clamd   ├──────────┤                             │
│  └─────────┘        │               │────────▶│ clamav   │  antivírus                  │
│                     └┬──────┬──────┬┘         └──────────┘                             │
│                      │      │      │                                                   │
│  ┌───────────────────▼┐     │   ┌──▼────────────────────────────────────────────────┐  │
│  │ capture            │     │   │ serviços de análise (internos, sem internet)      │  │
│  │ navegador headless │     │   │ capa · ghidra · unpack · oletools · emulate       │  │
│  └─────────┬──────────┘     │   │ android · extract · dotnet · jar · jsdeob ...     │  │
│            │                │   └───────────────────────────────────▲───────────────┘  │
│  ┌─────────▼──────────┐     │                                       │                  │
│  │ egress             │     │                                       │                  │
│  │ proxy filtrado     │     │                                       │                  │
│  │ para a internet    │     │                                       │                  │
│  └────────────────────┘     │                                       │                  │
│                             │                                       │                  │
│  ┌──────────────────────────▼───────────────────────────────────────┴───────────────┐  │
│  │ qemu-runner (QEMU/KVM, rede interna "sandbox", sem socket do Docker)             │  │
│  │                                                                                  │  │
│  │  VM A: overlay qcow2 + ISO da amostra + QGA + VNC + pcap do filter-dump          │  │
│  │  VM B: ...                                                                       │  │
│  └──────────────────────────────────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

- **web**: nginx servindo o build (React + Carbon) e fazendo proxy de `/api` para a API. Roda
  **sem root** (imagem `nginx-unprivileged`, porta interna 8080), com o sistema de arquivos
  somente leitura, sem capacidades e com limite de memória; o host publica `127.0.0.1:8080`.
- **api**: Fastify + Prisma. No boot aplica migrações, roda o seed do admin e garante o bucket no MinIO.
- **db**: PostgreSQL 16.
- **minio**: armazenamento S3-compatible das amostras, prints e pcaps (nunca exposto publicamente).
- **clamav**: antivírus ClamAV (`clamd` + `freshclam`), só na rede interna; varre cada
  arquivo enviado.
- **serviços de análise** (`capa`, `ghidra`, `unpack`, `oletools`, `emulate`, `android`, `extract`,
  `dotnet`, `jar`, `jsdeob`, `pydec`, `ml`): análise estática numa rede interna só com a API, sem
  internet, sem root e com a raiz somente leitura. Ver as seções abaixo.
- **capture**: navegador isolado que captura a página de um link, numa rede interna só com a API e
  o `egress`. Ver [Captura da página de um link](docs/analysis.pt-BR.md#captura-da-página-de-um-link).
- **egress**: a única saída para a internet da captura (e do download das regras do Suricata):
  resolve o nome uma vez, recusa rede interna, loopback e metadados de nuvem e conecta no IP
  conferido.
- **qemu-runner** (big-bang): o sandbox de análise. Controla **QEMU/KVM** direto: cada ambiente é
  um processo QEMU com um overlay qcow2 do template Windows, a amostra num CD-ROM somente leitura,
  o qemu-guest-agent para processos/Sysmon/autorun, VNC para o console e `filter-dump` para o pcap.
  A imagem compila **QEMU 11.1.4, SeaVGABIOS e OVMF/EDK2 do fonte** com um conjunto pequeno de
  patches de stealth (IDs de ACPI, remoção do `QEMU0002`, strings VBE neutras, PCDs Dell de firmware
  e logo de boot preto, além das identidades USB HID/xHCI) e roda com
  `-cpu host,-hypervisor,kvm=off`. O runner expõe uma pequena API
  de controle usada pela integração do sandbox, então console, artefatos e limpeza não precisam de
  um segundo plano de controle. Para uma implantação nova, `./scripts/sandbox-bootstrap.sh`
  constrói, valida e instala o template a partir de `SANDBOX_WINDOWS_ISO`/`SANDBOX_VIRTIO_ISO`. Ver o
  [guia do QEMU](docs/qemu.pt-BR.md).
- **suricata** (opcional, perfil `netcap`): lê o pcap produzido pelo runner QEMU com as regras ET
  Open, sem rede. O serviço `netcap` continua disponível para captura RouterOS/TZSP.
- Portas publicadas no host: **`127.0.0.1:8080`** (web, consumida pelo Cloudflare Tunnel) e
  **`127.0.0.1:9001`** (console do MinIO). O runner não publica porta; vive só na rede interna
  `sandbox`.

---

## Requisitos

- Docker + Docker Compose (plugin `docker compose`).
- **Linux x86_64 com `/dev/kvm`** para o sandbox: bare-metal, ou uma VM com virtualização aninhada exposta
  (Windows 11 com Docker Desktop e virtualização aninhada também funciona; Docker Desktop em macOS e
  Windows 10 não dá KVM). Sem KVM, análise de Windows não é utilizável.
- (Opcional, para expor) `cloudflared` instalado **no host**.
- (Opcional) um MikroTik CHR, só se você usar a captura legada RouterOS/TZSP em vez do
  `filter-dump` do QEMU.

---

## Como rodar

```bash
# 1) Configure as variáveis (senhas, segredo de sessão, admin)
cp .env.example .env
# edite o .env, principalmente: POSTGRES_PASSWORD, SESSION_SECRET, CAPTURE_TOKEN, CAPA_TOKEN,
# GHIDRA_TOKEN, UNPACK_TOKEN, OLETOOLS_TOKEN, EMULATE_TOKEN, ANDROID_TOKEN, EXTRACT_TOKEN, DATA_KEY, ADMIN_PASSWORD, MINIO_ROOT_PASSWORD e
# S3_SECRET_KEY (com o perfil netcap, também NETCAP_TOKEN e SURICATA_TOKEN)
# (com SESSION_SECRET, um dos tokens ou a senha do banco ou do MinIO no valor padrão, a API não sobe)

# 2) Monte e suba tudo
#    Para o sandbox, construa antes o template Windows (docs/qemu.pt-BR.md) e ponha em data/qemu/templates/.
docker compose build
docker compose up
```

Acesse: **http://localhost:8080**

> **Para abrir a outras pessoas** (homelab, piloto): siga o
> [checklist de implantação](docs/implantacao.pt-BR.md), que cobre Cloudflare Access, a VPN da captura,
> o backup fora do disco restaurado uma vez e o monitoramento.

> **Pacote para o servidor:** `node scripts/package-deploy.mjs` gera `release/deeplook-<data>-<commit>.zip`
> (e o `.sha256`) a partir de um commit, só com o que o `docker compose up -d --build` precisa: sem
> `node_modules`, `dist`, dados, `.env` nem testes. `--list` mostra o que entraria e `--ref` escolhe
> o commit. Como instalar e atualizar com ele está no [checklist](docs/implantacao.pt-BR.md), passo 1.
>
> **Versões no GitHub:** ao subir uma tag `vX.Y.Z` (`git tag -a v1.2.0 -m "DeepLook 1.2.0" && git push
> origin v1.2.0`), a action [`release.yml`](.github/workflows/release.yml) gera o mesmo pacote,
> confere o `.zip` extraído e publica uma Release com `deeplook-v1.2.0.zip`, o `.sha256`, os passos de
> instalação e as notas das mudanças. Tag com hífen (`v1.2.0-rc1`) sai como pré-release; pela aba
> Actions dá para refazer o pacote de uma tag que já existe.

> Dica: rode em segundo plano com `docker compose up -d` e veja os logs com
> `docker compose logs -f`.

---

## Primeiro acesso

O **admin** é criado automaticamente no primeiro boot a partir das variáveis
`ADMIN_EMAIL` / `ADMIN_PASSWORD` / `ADMIN_NAME`.

1. Entre em **/login** com essas credenciais e defina uma senha nova, pedida no primeiro
   acesso. Em produção, o login com as senhas padrão publicadas (`admin12345`,
   `change-me-admin-password`) é recusado, porque qualquer um que as conheça trocaria a senha
   antes de você: defina `ADMIN_PASSWORD` no `.env` e reinicie (o seed troca a senha padrão
   pela do `.env`).
2. Vá em **Administração → Chaves de ativação** e **gere uma chave**.
3. Compartilhe a chave com o amigo — ele se cadastra em **/register**
   informando a chave (o cadastro só é possível com uma chave válida).

---

## Documentação

- [Usuários e acesso](docs/access.pt-BR.md): Papéis, política de senha, AD/LDAP, 2FA, passkeys e tokens de API.
- [Análise de amostras](docs/analysis.pt-BR.md): Antivírus, captura de links e todas as análises estáticas que a API executa sobre uma amostra.
- [Triagem, relatórios e inteligência](docs/triage.pt-BR.md): Regras de triagem, pontuação de risco, casos, base de conhecimento, ATT&CK e reputação externa.
- [Operação e segurança](docs/operations.pt-BR.md): Backup, integridade, auditoria, Cloudflare Tunnel, monitoramento, alertas e avisos de segurança.
- [Configuração](docs/configuration.pt-BR.md): Todas as variáveis de ambiente.
- [Sandbox de análise](docs/sandbox.pt-BR.md): O sandbox QEMU/KVM: console, artefatos, Sigma, dumps de memória e endpoints.
- [Interface](docs/interface.pt-BR.md): Idioma e aparência da interface.
- [Desenvolvimento e testes](docs/development.pt-BR.md): Estrutura do projeto, desenvolvimento local, qualidade de código, testes e smoke test.
- [Checklist de implantação](docs/implantacao.pt-BR.md)
- [Guia do QEMU](docs/qemu.pt-BR.md)
- [Template do Windows](docs/template-windows.pt-BR.md)

---

## Créditos

- **Ícones:** os ícones da interface (`apps/web/public/icons`) tiveram origem nos ícones **Silk**, do
  [FamFamFam](http://www.famfamfam.com/lab/icons/silk/), de Mark James, licenciados sob
  [Creative Commons Attribution 2.5](https://creativecommons.org/licenses/by/2.5/). Obrigado!
- **Pacotes de regras YARA:** cada pacote em `apps/api/rules/` mantém a licença dos autores (`LICENSE`
  na pasta do pacote; resumo na seção Regras YARA).
- **AVclass:** a taxonomia e as regras de apelido do [malicialab/avclass](https://github.com/malicialab/avclass),
  sob a licença MIT, convertidas em `apps/api/src/lib/avclass.json`.
- **LOLDrivers e LOLRMM:** as listas do [magicsword-io](https://github.com/magicsword-io), sob a licença
  Apache-2.0, convertidas em `apps/api/src/lib/lol/`.
- **Versões do Visual Studio no Rich header:** a tabela `comp_id.txt` do
  [richprint](https://github.com/dishather/richprint), de dishather, sob a licença BSD-2-Clause, convertida
  em `apps/api/src/lib/rich-products.json`.

## Licença

O DeepLook é distribuído sob a [Licença MIT](LICENSE). Componentes de terceiros mantêm as próprias
licenças: os pacotes de regras YARA e os ícones Silk acima.

## Segurança

Achou uma vulnerabilidade? Relate em sigilo, como descrito no [SECURITY.md](SECURITY.md), e não numa
issue pública.

# 🖥️ Sandbox de análise no QEMU/KVM (big-bang)

> 🇺🇸 [Read in English](qemu.md)

Este é o sandbox padrão: a API fala com o container **qemu-runner**, que controla **QEMU/KVM**
direto. O runner expõe uma pequena API de controle (ticket, clone, config, tasks, VNC, screenshot,
guest agent) usada pelo DeepLook, então console, artefatos, Sysmon, execução automática, dump de
memória e limpeza continuam funcionando sem um segundo plano de controle.

```
web -> api -> qemu-runner (rede interna "sandbox") -> um processo QEMU por ambiente
                                                       ├─ overlay qcow2 do template
                                                       ├─ ISO da amostra (CD-ROM somente leitura)
                                                       ├─ QGA  (processos, Sysmon, autorun)
                                                       ├─ VNC  (socket Unix -> noVNC)
                                                       └─ filter-dump (um pcap por execução)
```

---

## 1. Requisitos

- **Linux x86_64 com KVM**: `/dev/kvm` presente e utilizável. Bare-metal, ou uma VM com **virtualização
  aninhada** exposta.
- **Docker + Docker Compose**.
- Windows 11 com Docker Desktop e virtualização aninhada também funciona. **Docker Desktop em macOS
  e Windows 10 não fornece KVM**; sem KVM, o QEMU cai no TCG, lento demais para uma VM Windows de
  análise.
- Um template Windows em qcow2 (seção 3). A execução da amostra precisa do **qemu-guest-agent**
  dentro do guest; o Sysmon é recomendado.
- Para o qemu-guest-agent, o template precisa do driver VirtIO serial. O disco e a rede podem ficar
  em AHCI/e1000e (sem VirtIO block/net), mais parecido com uma máquina real.

Confira o host:

```bash
ls -l /dev/kvm
# opcional: sudo apt install cpu-checker && sudo kvm-ok
```

O container do runner roda com o usuário da imagem Node (uid 1000), com `/dev/kvm` e o grupo
`KVM_GID` (padrão 104):

```yaml
devices: ['/dev/kvm']
group_add: ['104']
```

Se o `KVM_GID` do host for outro (`stat -c '%g' /dev/kvm`), ajuste no `.env`.

---

## 2. Subida rápida

```bash
# 1. Configure os segredos (nunca comite o .env)
cp .env.example .env
# defina pelo menos: SESSION_SECRET, QEMU_RUNNER_PASSWORD, POSTGRES_PASSWORD,
# MINIO_ROOT_PASSWORD, S3_SECRET_KEY, ADMIN_PASSWORD, DATA_KEY

# 2. Construa o template Windows uma vez (seção 3) e copie para a pasta do runner
mkdir -p data/qemu/templates
cp /caminho/windows.qcow2 data/qemu/templates/windows.qcow2
cp /caminho/OVMF_VARS.fd data/qemu/templates/OVMF_VARS.fd

# 3. Suba a pilha
docker compose up -d --build

# 4. Confira o sandbox
curl -s http://127.0.0.1:8080/api/sandbox/health   # como admin, com o cookie da sessão
```

### 2.1 Build automatizado do template

Para uma implantação nova, o bootstrap opcional constrói e valida o template Windows com o mesmo
QEMU/OVMF/SMBIOS do runner, instala de forma atômica e atualiza o `.env`:

```bash
export SANDBOX_WINDOWS_ISO=/caminho/windows.iso
export SANDBOX_VIRTIO_ISO=/caminho/virtio-win.iso
./scripts/sandbox-bootstrap.sh
```

As ISOs são fornecidas pelo usuário; o projeto não baixa nem redistribui o Windows. O bootstrap exige
`/dev/kvm`, baixa Sysmon/Autologon em `data/qemu/build/tools`, constrói dentro da imagem do runner
(20-40 min), mantém um backup `.old-*` do template anterior e roda
`scripts/sandbox-real-check.mjs --read-only` dentro da rede da API depois de subir a stack (o
próprio build valida o guest). A checagem entra com `ADMIN_EMAIL`/`ADMIN_PASSWORD`; troque a senha
do admin antes da primeira execução, ou use `--no-validate`. Use `--no-enable` para não alterar o `.env`. A persona vem de
`scripts/qemu-template/persona.env`; a senha gerada fica em
`data/qemu/build/persona-password`, modo `600`.

Variáveis do `.env` (todas também no `.env.example`):

```dotenv
SANDBOX_ENABLED=true
SANDBOX_CONSOLE_ENABLED=true

QEMU_RUNNER_URL=http://qemu-runner:8006
QEMU_RUNNER_USER=deeplook
QEMU_RUNNER_PASSWORD=<openssl rand -hex 24>
QEMU_RUNNER_TOKEN=
QEMU_NODE=qemu
QEMU_TEMPLATE_VMID=1000
QEMU_ISO_STORAGE=local
QEMU_DATA_DIR=./data/qemu

QEMU_CPUS=8
QEMU_MEMORY_MB=4096
QEMU_RUNNER_MEM_LIMIT=24g

SANDBOX_CAPTURE_MODE=qemu
QEMU_CAPTURE=true
QEMU_ALLOW_EGRESS=false

QEMU_UEFI=true
QEMU_TPM=false
QEMU_CPU_MODEL=host
QEMU_CPU_FLAGS=-hypervisor,kvm=off
QEMU_MACHINE=q35
QEMU_MAC_PREFIX=B8:2A:72
QEMU_DISK_MODEL=Samsung SSD 870 EVO 500GB
QEMU_BOOT_ORDER=c
QEMU_SANDBOX=true
QEMU_SMBIOS=
QEMU_MAX_ISO_MB=1024

SANDBOX_TTL_MINUTES=60
SANDBOX_MAX_ACTIVE=4
SANDBOX_MAX_PER_USER=2
```

`QEMU_RUNNER_URL` é o endpoint de controle do runner. Ele precisa estar preenchido com o sandbox
habilitado.

O runner **não publica porta**; vive só na rede interna `sandbox`. A API é o único cliente.

---

## 3. Template Windows

O template é um **qcow2 desligado** com:

- Windows 10/11 (LTSC é uma boa escolha para laboratório);
- as ferramentas de análise que você usa;
- o **driver VirtIO serial** e o **qemu-guest-agent**;
- **Sysmon** (recomendado; o coletor de artefatos lê os eventos);
- logon automático de um usuário comum (para a execução automática aparecer no console);
- Windows Update desligado e submissão de amostras do Defender desligada.

### 3.0 Perfis de hardware

A identidade da máquina é um perfil em `scripts/qemu-template/profiles/<id>.env`. O perfil define
SMBIOS/BIOS, quantidade/modelo de CPU, modelo/serial do disco, OUI do MAC e persona. Selecione com:

```bash
./scripts/sandbox-bootstrap.sh --list-profiles
./scripts/sandbox-bootstrap.sh --profile dell-precision-5810
# troca para um template ja construido (sem ISOs):
./scripts/sandbox-bootstrap.sh --profile hp-z440 --activate
```

O bootstrap constrói `data/qemu/build/<profile>/out`, instala
`data/qemu/templates/<profile>/{windows.qcow2,OVMF_VARS.fd}` e aponta o `.env` para esse template
(`QEMU_PROFILE`, `QEMU_TEMPLATE_PATH`, `QEMU_TEMPLATE_VARS`) como padrão. Perfis existentes:

| Perfil | Identidade |
|---|---|
| `dell-precision-5810` | Dell Precision Tower 5810 / Xeon E5-2667 v4 | validado |
| `hp-z440` | HP Z440 Workstation / Xeon E5-2667 v4 | validado |
| `lenovo-p510` | Lenovo ThinkStation P510 / Xeon E5-2667 v4 | validado |
| `dell-q35-nvme` | Dell Precision 5810 / Q35 / NVMe Intel | validado |
| `dell-optiplex-9020` | Dell OptiPlex 9020 / Core i7-4770 / Q87 | validado (padrão) |
| `hp-elitedesk-800-g1` | HP EliteDesk 800 G1 SFF / Core i7-4770 | catálogo; construir sob demanda |
| `lenovo-thinkcentre-m93p` | Lenovo ThinkCentre M93p / Core i7-4770 | catálogo; construir sob demanda |

O perfil no `.env` é o padrão; o diálogo de início lista os templates instalados e permite escolher
outro perfil para um ambiente (`profile` no `POST /api/entries/:id/sandbox`). Vários templates podem
coexistir. O chipset do QEMU continua Q35/ICH9 em todos os perfis: SMBIOS sozinho não transforma Q35 em
C612/X99. O perfil `dell-q35-nvme` usa um controlador NVMe com ID Intel e subsystem Dell; o
C612+NVMe foi tentado separadamente, mas o ID da host bridge C612 continua bloqueando o boot (9.1).
Os perfis consumer usam o modelo `Haswell` do QEMU com a brand CPUID trocada para Core i7-4770; o
template `dell-optiplex-9020` foi construído e inicializado com 4c/8t e 8 GB. As identidades HP/Lenovo
consumer ficam no catálogo até serem construídas; templates antigos precisam de rebuild (ou
`profile.json` atualizado) para usar os metadados por perfil.

### 3.0.1 Template Linux

`./scripts/sandbox-linux.sh` constrói e instala `data/qemu/templates/linux-ubuntu` (`disk.qcow2`,
`OVMF_VARS.fd` e um `profile.json` com `"os": "linux"`), sem ISO. Precisa de KVM e de acesso a
`cloud-images.ubuntu.com`, `archive.ubuntu.com`, `security.ubuntu.com` e `packages.microsoft.com`. O
`QEMU_PROFILE` continua sendo o do Windows: o DeepLook usa este template para as amostras de Linux. Para fazer
o seu, ponha um `disk.qcow2` em outra pasta de `data/qemu/templates/`, com o `qemu-guest-agent`, o Sysmon para
Linux, o `auditd` e o Python 3 (veja `scripts/qemu-template/setup-linux.sh`).

### 3.0.2 Template Android

`./scripts/sandbox-android.sh` constrói e instala `data/qemu/templates/android`: a imagem do BlissOS 15.9, conferida por
SHA-256 e sem alteração, com o `qemu-guest-agent` e o Frida ao lado, e uma primeira partida com KVM para cada ambiente
subir mais depressa. Precisa de acesso a `sourceforge.net`, `github.com` e `deb.debian.org`. Cada VM usa 4 GB de memória.

### 3.1 Construtor unattended

`scripts/qemu-template/build-windows.sh` monta tudo num host Linux com QEMU, OVMF e
`xorriso`/`genisoimage`:

```bash
WIN_ISO=/caminho/en-us_windows_10_enterprise_ltsc_2021.iso \
VIRTIO_ISO=/caminho/virtio-win-0.1.271.iso \
BUILD_DIR=/tmp/winbuild \
./scripts/qemu-template/build-windows.sh
```

Para mídia Windows UEFI o builder copia o ISO localmente e troca o `efisys.bin` escondido do El
Torito pelo `efisys_noprompt.bin` da própria mídia, eliminando a espera por tecla no prompt
"Press any key". Também dá ao container de build mais RAM que o guest
(`SANDBOX_BUILD_MEM_LIMIT`, padrão `12g`); o perfil consumer usa 8 GB. O ISO original não é alterado.

Saída:

```
/tmp/winbuild/out/windows.qcow2
/tmp/winbuild/out/OVMF_VARS.fd
```

Copie os dois para `data/qemu/templates/` (`windows.qcow2` e `OVMF_VARS.fd`). O construtor:

- sobe o ISO do Windows com UEFI e um `autounattend.xml` (GPT/EFI, conta da persona, autologon,
  sem OOBE);
- instala o driver VirtIO serial e o QGA a partir do ISO virtio-win;
- instala o Sysmon pelo ISO de ferramentas e mantém a configuração num caminho genérico; o
  serviço/driver e o `C:\Windows\Sysmon64.exe` continuam (remover essa assinatura exige um coletor
  ETW próprio), mas `C:\Tools` e o `.bat` somem;
- move a senha do autologon para o segredo LSA, desliga Windows Update, tempo real/submissão do
  Defender e hibernação, e remove logs do build, sobras do unattend, ferramentas, entradas de
  Prefetch e o log do Sysmon;
- reinicia e espera `C:\Windows\Temp\winsetup.done` pelo QGA, apaga a sentinela, limpa o log do
  Sysmon e desliga a VM antes de converter o disco para qcow2.

Use o **mesmo QEMU customizado** do runner ao construir o template; um template instalado com o QEMU
de estoque do Debian mantém chaves de PnP antigas mesmo depois que os dispositivos customizados as
substituem. O caminho recomendado é rodar o construtor dentro da imagem do runner:

```bash
mkdir -p /tmp/winbuild
docker run --rm --device /dev/kvm --group-add 104 \
  -v "$PWD/scripts:/scripts:ro" \
  -v /tmp/winbuild:/build \
  -v /caminho/windows.iso:/isos/windows.iso:ro \
  -v /caminho/virtio-win.iso:/isos/virtio.iso:ro \
  -e WIN_ISO=/isos/windows.iso -e VIRTIO_ISO=/isos/virtio.iso \
  -e BUILD_DIR=/build -e OUT_DIR=/build/out \
  --entrypoint /bin/bash deeplook-qemu-runner \
  -c '/scripts/qemu-template/build-windows.sh'
```

O construtor usa o `/opt/qemu` da imagem (QEMU 11.1.4 + patches), `python3`, `genisoimage` e
`qemu-img`; não precisa de QEMU no host. O `CPU_FLAGS` e o `SMBIOS` padrão são o mesmo perfil stealth
do runner; sobrescreva com `-e CPU_FLAGS=...` / `-e SMBIOS=...` só se mudar o hardware alvo.

O script deixa a VM ligada se o QGA não responder, para você abrir o VNC em `127.0.0.1:5902` e
inspecionar. Os logs ficam em `/tmp/winbuild/`.

O template é construído com uma senha gerada e uma persona de `persona.env`; quando o Autologon
está disponível, a senha fica no segredo LSA do guest e não sobra em
`Winlogon\DefaultPassword`. Se o download falhar, o setup mantém o fallback em texto claro e
registra um aviso. Arquivos do construtor em `scripts/qemu-template/`:

| Arquivo | Para que serve |
| ------------------ | --------------------------------------------------------------------------- |
| `autounattend.xml` | Windows Setup: UEFI/GPT, chave, conta da persona, autologon, primeiro logon |
| `persona.env`      | usuário, hostname, organização, locale e fuso do guest                      |
| `setup.ps1`        | instala QGA/Sysmon, configura o autologon LSA, limpa os rastros e reinicia  |
| `sysmonconfig.xml` | configuração do Sysmon, copiada para um caminho genérico e carregada pelo serviço |
| `qga-wait.py`      | espera o QGA e a sentinela, apaga a sentinela e limpa o log do Sysmon       |
| `qmp-key.py` | martela uma tecla para o ISO do Windows bootar do CD no primeiro boot |

### 3.2 Template manual

Se você já tem um template qcow2/raw de outro hypervisor:

1. Exporte ou copie o disco qcow2/raw do outro hypervisor.
2. Converta: `qemu-img convert -O qcow2 disco.raw windows.qcow2`.
3. Boote uma vez no runner (ou com a mesma linha de comando do QEMU) e garanta que o controlador de
   disco e a placa de rede batem com o padrão do runner: **AHCI/SATA** (`ide-hd`) e **e1000e**. Um
   template instalado com VirtIO block/net pode não bootar em AHCI/e1000e; reconstrua ou mantenha os
   dispositivos VirtIO e ajuste os argumentos do runner.
4. Instale o QGA (VirtIO serial + `qemu-ga-x86_64.msi`) e o Sysmon.
5. Desligue com o sistema limpo e use o qcow2 como template.

O runner copia o `OVMF_VARS.fd` por VM. Se o template não tiver `OVMF_VARS.fd`, o runner usa o padrão
da distribuição; o Windows costuma achar a própria entrada de boot, mas manter o NVRAM do template é
mais determinístico.

---

## 4. Como o provisionamento funciona

1. A API baixa a amostra e monta uma ISO9660 só com ela, com label de volume genérico. Nenhum
   arquivo de hash ou LEIA-ME vai para o guest.
2. Envia a ISO ao runner (`POST /nodes/<node>/storage/<storage>/upload`, multipart em streaming).
3. Pede o próximo VMID (`/cluster/nextid`) e clona o template
   (`POST /nodes/<node>/qemu/<template>/clone`). O runner cria um overlay qcow2 com o template como
   **backing file** (instantâneo, copy-on-write); se o template não servir, a API cai para cópia
   cheia.
4. Configura o clone (`PUT .../config`): nome, descrição, tags e `ide2=<iso>,media=cdrom`.
5. Liga o clone (`POST .../status/start`); o runner sobe o QEMU/KVM e devolve uma task.
6. O console abre por `vncproxy` + `vncwebsocket` (noVNC), e o coletor de artefatos usa QGA
   (`agent/exec`) e QMP (`screendump`).

Ao encerrar, a API:

1. faz a última coleta de artefatos;
2. desliga a VM (`status/shutdown` e, se preciso, `status/stop`);
3. busca o pcap no runner (`/runner/vms/<vmid>/pcap`), guarda no MinIO e enfileira o Suricata;
4. apaga a VM (`DELETE /qemu/<vmid>`) e a ISO da amostra.

O runner apaga junto o overlay, a cópia do NVRAM OVMF, o pcap e a pasta de log.

---

## 5. Console e credenciais

- O VNC do QEMU escuta num **socket Unix** dentro da pasta da VM; nada é exposto em TCP.
- O runner define uma senha VNC efêmera (`set_password`) e a devolve no `vncproxy`.
- A API faz o proxy do WebSocket no backend; o navegador só vê
  `/api/sandbox/<id>/console/ws`.
- O noVNC busca a senha efêmera em `GET /api/sandbox/:id/console/credentials` no handshake RFB. O
  ticket nunca chega ao front.
- A janela do console tem a toolbar (estender, capturar tela, descartar); o botão de captura lê o
  canvas do noVNC.

O ticket do runner é derivado de `QEMU_RUNNER_PASSWORD` e é estável entre reinícios do runner, então
o cache de ticket da API continua válido. Trocar a senha invalida o ticket antigo.

---

## 6. Captura de rede

Com `QEMU_CAPTURE=true` e `SANDBOX_CAPTURE_MODE=qemu` (ou `auto`), o runner sobe o QEMU com:

```
-object filter-dump,id=dump0,netdev=net0,file=<vm>/traffic.pcap
```

O pcap é da VM, do boot ao desligamento. A API baixa no fim da sessão e guarda em
`sandbox/<entry>/<session>/captura.pcap`; o Suricata lê com as regras ET Open (se `SURICATA_URL`
estiver configurado). Sem MikroTik, sem TZSP, sem netcap.

Contagem de pacotes: o runner conta os registros do pcap ao servir o arquivo (`x-packets`); a API usa
isso para decidir se enfileira o Suricata.

### Saída (egress)

O analista escolhe a rede a cada ambiente ([`docs/sandbox.pt-BR.md`](sandbox.pt-BR.md), "Rede da VM"). As duas
primeiras opções já vêm prontas e não deixam nada sair:

- **Isolada:** a rede user-mode do QEMU com `restrict=on`: o guest recebe IP e gateway, mas não alcança
  o host, a LAN nem a internet.
- **Internet simulada:** o QEMU entrega os quadros a um processo do gateway (`/opt/netgw/netgw`) por um
  socket Unix (`-netdev stream`). Se o gateway cair, a VM fica sem rede.

A **internet real** vem desligada. Para oferecê-la:

1. No `.env`, ligue o perfil e aponte o runner para o proxy:
   ```bash
   COMPOSE_PROFILES=sandbox-internet
   QEMU_EGRESS_PROXY=http://sandbox-egress:3128
   ```
   (já usa outro perfil? separe por vírgula.)
2. Mande a sub-rede dele por uma VPN. Sem isso, o atacante vê **o seu IP**, e o seu provedor pode receber
   denúncia de abuso. Com o WireGuard no host (`wg0`):
   ```bash
   sudo ip route add default dev wg0 table 251
   ```
   ```bash
   sudo ip rule add from 172.31.253.0/24 table 251 priority 251
   ```
3. Suba e confira que o IP de saída é o da VPN:
   ```bash
   docker compose up -d --build
   ```
   ```bash
   docker compose exec sandbox-egress node -e "require('https').get('https://ifconfig.me/ip',r=>r.pipe(process.stdout))"
   ```

O runner continua na rede interna: a única saída é o `sandbox-egress`, que resolve o nome uma vez e recusa
rede interna, loopback, metadados de nuvem e as portas de `SANDBOX_EGRESS_BLOCKED_PORTS`. O DNS da amostra
vai por TCP, pelo mesmo proxy, ao `QEMU_EGRESS_DNS`.

`QEMU_ALLOW_EGRESS=true` (legado) só tira o `restrict=on` do modo isolado; prefira os modos acima.

---

## 7. Variáveis de ambiente

| Variável | Descrição | Padrão |
| --------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------- |
| `QEMU_RUNNER_URL` | URL do runner vista pela API | `http://qemu-runner:8006` |
| `QEMU_RUNNER_USER` | Usuário do runner (login do ticket da API) | `deeplook` |
| `QEMU_RUNNER_PASSWORD` | Segredo compartilhado (login da API e derivação do ticket VNC) | — |
| `QEMU_RUNNER_TOKEN` | Token dos endpoints internos `/runner/*`; vazio = senha | — |
| `QEMU_NODE` | Nome lógico do nó na API de controle | `qemu` |
| `QEMU_TEMPLATE_VMID` | VMID lógico do template | `1000` |
| `QEMU_TEMPLATE_PATH` | qcow2 do template dentro do runner | `/var/lib/deeplook/templates/windows.qcow2` |
| `QEMU_TEMPLATE_VARS` | NVRAM OVMF do template dentro do runner | `/var/lib/deeplook/templates/OVMF_VARS.fd` |
| `QEMU_DATA_DIR` | Pasta do host montada em `/var/lib/deeplook` | `./data/qemu` |
| `QEMU_CPUS` / `QEMU_MEMORY_MB` | vCPU e RAM por ambiente | `8` / `4096` |
| `QEMU_CPU_CORES` / `QEMU_CPU_THREADS` | Topologia opcional; `8` + `4`/`2` = 4c/8t | vazio / vazio |
| `QEMU_RUNNER_MEM_LIMIT` | Limite de memória do container do runner (todas as VMs) | `24g` |
| `QEMU_CAPTURE` | pcap por ambiente com `filter-dump` | `true` |
| `QEMU_ALLOW_EGRESS` | Remove o `restrict=on` do slirp (seção 6) | `false` |
| `QEMU_UEFI` | Usa OVMF (o template precisa bater) | `true` |
| `QEMU_TPM` / `QEMU_SWTPM_BIN` | swtpm por VM (Windows 11) | `false` / `swtpm` |
| `QEMU_CPU_MODEL` / `QEMU_CPU_FLAGS` | Modelo do `-cpu` e flags extras | `host` / `-hypervisor,kvm=off` |
| `QEMU_MACHINE` | Tipo de máquina do QEMU | `q35` |
| `QEMU_MAC_PREFIX` | OUI do MAC do guest (nunca `52:54:00`) | `B8:2A:72` |
| `QEMU_DISK_MODEL` | Modelo do disco AHCI emulado | `Samsung SSD 870 EVO 500GB` |
| `QEMU_BOOT_ORDER` | Ordem de boot do QEMU | `c` |
| `QEMU_SANDBOX` | Seccomp do próprio QEMU | `true` |
| `QEMU_SMBIOS` | Argumentos `-smbios` extras separados por `;` (vazio = perfil Dell padrão) | — |
| `QEMU_MAX_ISO_MB` | Teto do upload da ISO | `1024` |
| `QEMU_RECORD_EVERY_S` / `QEMU_RECORD_MAX_FRAMES` / `QEMU_RECORD_MAX_MB` | Gravação da tela: segundos entre os quadros (`0` desliga), quadros e tamanho por ambiente | `2` / `200` / `32` |
| `SANDBOX_CAPTURE_MODE` | `auto`, `qemu`, `mikrotik`, `off` | `auto` |
| `SANDBOX_TTL_MINUTES` | Tempo de vida de um ambiente | `60` |
| `SANDBOX_MAX_ACTIVE` / `SANDBOX_MAX_PER_USER` | Limites de ambientes ativos | `4` / `2` |

O runner lê só as variáveis `QEMU_*`; a API lê as de controle e usa o cliente interno do runner.

---

## 8. Segurança

O runner é um **sandbox sacrificial**, não um serviço confiável:

- **Sem socket do Docker.** O runner não cria containers nem toca no host.
- **Sem mounts do host** além de `QEMU_DATA_DIR`; a raiz é somente leitura, `/tmp` e `/run` são
  tmpfs, e todas as capacidades são removidas.
- **QEMU sem root** (usuário da imagem Node, uid 1000) com apenas `/dev/kvm`.
- **Rede interna**: o runner fica só na `sandbox`, uma bridge `internal` sem endereço do host. Não
  alcança o banco, o MinIO, a internet nem a LAN. A API é o único cliente.
- **Sem pastas compartilhadas / clipboard / SPICE / 9p** entre host e guest. A amostra entra por uma
  ISO somente leitura.
- **Seccomp do QEMU** (`-sandbox on,...`) e o perfil seccomp do container.
- **Overlay por ambiente**: o template nunca é escrito; o clone é descartado.
- **Sem segredos de amostra no runner**: ele não tem credenciais do S3. A API manda a ISO e busca o
  pcap.

Um escape de QEMU/KVM não é impossível. Se o runner divide o host com a API, o banco e o MinIO, um
escape pode alcançá-los. Para produção, rode o runner num **host separado** (ou pelo menos num host
Docker/VM separado) e conecte a API por uma rede privada. O compose padrão mantém o runner numa
bridge interna, o que limita a rede, mas não um comprometimento do kernel/host.

Além disso:

- Mantenha QEMU, o kernel e a imagem do container atualizados. O QEMU tem um fluxo regular de CVE.
- Não exponha a porta do runner. Ela não é publicada.
- Mantenha `QEMU_RUNNER_PASSWORD` longo e único; é a única credencial entre API e runner.
- O template Windows não deve ter credenciais reais, perfis de navegador ou dados corporativos.
- Backup: só o template e `QEMU_DATA_DIR` importam; os overlays são descartáveis.

---

## 9. Stealth (build atual)

A imagem do runner compila **QEMU 11.1.4, SeaVGABIOS 1.17.0 e OVMF (EDK2 stable-202508) do fonte**.
O conjunto de patches/build é:

1. OEM ID / table ID de ACPI do QEMU: `BOCHS`/`BXPC` → `DELL`/`CBX3`.
2. O QEMU deixa de expor o dispositivo ACPI `QEMU0002` (fw_cfg) no DSDT.
3. Strings VBE/debug do SeaVGABIOS: `SeaBIOS` → `Dell Inc.`/`VGA BIOS` (a option ROM é recompilada,
   não é patch binário).
4. PCDs do OVMF: vendor de firmware `Dell Inc.`, versão `2.18.0`, OEM/table/creator IDs padrão de
   ACPI `DELL`/`CBX3`/`DELL` (isso cobre também a tabela BGRT), e o logo do TianoCore trocado por um
   frame preto.
5. Identidades USB: os dispositivos HID do QEMU usam vendor/product e strings Logitech; o controlador
   NEC xHCI vira um Intel C612 `8086:8d31` com subsystem ID Dell.


O resto é configuração:

- `QEMU_CPU_FLAGS=-hypervisor,kvm=off` esconde o bit de hypervisor no CPUID e a folha de vendor
  `KVMKVMKVM`. O Windows 10 LTSC sobe e o QGA funciona com isso; teste a sua versão do Windows.
- `QEMU_SMBIOS` fornece um perfil consistente de Dell Precision 5810 (tipos 0/1/2/3/4/11/17, BIOS A34) que combina
  com o Xeon E5-2667 v4 do host. Ajuste ao hardware que você quer imitar; o construtor usa o mesmo
  perfil.
- AHCI + `e1000e` + modelo/serial de disco realistas + OUI de MAC real (nunca `52:54:00`).
- Sem VirtIO de disco/rede, sem 9p, sem clipboard, sem SPICE, sem `vmport`/`pvpanic`/virtio-rng/balloon.
- Construa o template com o **mesmo QEMU, OVMF e SMBIOS**. Um template instalado com o QEMU de estoque
  mantém chaves de PnP antigas (`ACPI\QEMU0002`, `PCI\VEN_1234...`) mesmo depois de os dispositivos
  sumirem; o Windows só as remove numa instalação nova ou com limpeza via `pnputil`.

### 9.1 Stealth check

`scripts/qemu-template/stealth-check.c` é uma ferramenta de console Windows x64 (compilada com
MinGW-w64) que imprime CPUID, SMBIOS, tabelas ACPI, chaves de enum ACPI/PCI, MACs, valores de
BIOS/disco no registro e serviços/processos de análise. Ela não fica instalada no template: o host
envia para um caminho temporário, executa e apaga.

```bash
# no host, com o ambiente rodando:
python3 scripts/qemu-template/run-stealth-check.py \
  --socket data/qemu/vms/<vmid>/qga.sock
```

Resultado esperado com o build atual:

```
cpuid_hypervisor_bit=0
cpuid_hypervisor_vendor=
acpi_blob_DSDT_qemu0002=0
acpi_blob_DSDT_bochs=0
acpi_blob_DSDT_bxpc=0
acpi_FACP_oem_id=DELL
acpi_FACP_table_id=CBX3
acpi_BGRT_oem_id=DELL
acpi_BGRT_table_id=CBX3
acpi_BGRT_creator_id=DELL
pci_enum_VEN_1234&DEV_1111...=present   # VGA de estoque, o vazamento de VGA que fica
pci_enum_VEN_1AF4&DEV_1003...=present   # VirtIO serial do QGA (necessário)
```

Medido no host de desenvolvimento (Windows 10 LTSC 2021, QEMU 11.1.4):

| Sinal | QEMU/template de estoque | Build atual |
| ----------------------------- | ------------------------ | ------------------------------------ |
| Bit de hypervisor no CPUID | `1` | `0` |
| Vendor de hypervisor no CPUID | `KVMKVMKVM` | vazio |
| OEM/table IDs de ACPI | `BOCHS`/`BXPC` | `DELL`/`CBX3` |
| OEM/table/creator do BGRT | `INTEL`/`EDK2`/vazio | `DELL`/`CBX3`/`DELL` |
| `QEMU0002` no DSDT/enum | presente | ausente |
| SMBIOS BIOS/CPU/DIMM | `QEMU`/`pc-q35-...` | Dell A34 / Xeon E5-2667 v4 / DIMM Samsung |
| Chipset | Q35/ICH9 | Q35/ICH9 (tentativa C612 quebra o boot do Windows) |
| Controlador NVMe | — | Intel `8086:5845`, modelo `INTEL SSDPEKKW512G7`, subsystem Dell |
| Subsystem LPC/SMBus/AHCI do ICH9 | `1af4:1100` | Intel `8086:2918` / `8086:2930` / `8086:2922` |
| Subsystem da host bridge / VGA | `1af4:1100` | Intel `8086:29c0` / QEMU `1234:1111` |
| Topologia de CPU | 4 vCPU | 8 vCPU (combina com o E5-2667 v4) |
| ID PCI da VGA | `1234:1111` | `1234:1111` (mantido para o display; subsystem `1234:1111`) |
| Strings da option ROM da VGA | `SeaBIOS ...` | `Dell Inc. ...` |
| USB HID | `0627:0001` | Logitech `046d:c31c`/`046d:c077` |
| USB xHCI | `1033:0194` | Intel C612 `8086:8d31`, subsystem Dell |
| VirtIO serial do QGA | `1AF4:1003` | `1AF4:1003` (necessário) |
| OUI do MAC | `52:54:00` | `B8:2A:72` (Dell) |

Vazamentos conhecidos que ficam:

- QGA (porta VirtIO serial + serviço) e Sysmon (serviço/driver). São necessários para os artefatos e
  a execução automática. Renomear serviço/executável ajuda contra commodity, não contra amostras
  direcionadas.
- O **ID PCI da VGA** continua `1234:1111`. Trocar para Intel/Matrox/NVIDIA fez o Windows não
  inicializar o display, mesmo recompilando a option ROM com o header PCI correspondente e
  instalando o template do zero com o ID trocado. A option ROM é neutra, mas o ID fica até existir
  um dispositivo de display customizado com driver no guest (ou passthrough de GPU).
- Os **IDs do chipset Q35/ICH9** continuam de estoque. O experimento C612 foi isolado: o ID do LPC
  C612 (`8086:8d44`) e o do SMBus (`8086:8d22`) inicializam, mas o ID da host bridge C612
  (`8086:6f00`) faz o Windows parar antes de inicializar o display; o SMBus também não tem driver e
  aparece com erro. Um perfil C612/X99 completo precisa de host bridge emulada corretamente (ou
  passthrough) e driver compatível de SMBus/storage, não só do patch de IDs PCI.
- **Timing/exits de KVM não estão resolvidos.** `rdtsc` em volta de um `cpuid` mede mediana de cerca
  de 2.300 ciclos no guest, contra ~18-21 ciclos de um `rdtsc` simples (o `cpuid` nativo do host é
  ~104 ciclos); `+invtsc`, `-pmu` e `kernel_irqchip=on` não mudaram a mediana. O Pafish marca "RDTSC forcing a VM exit". CPUID é um
  exit tratado abaixo do QEMU; fechar isso exige outro hypervisor/kernel ou hardware, não mudança de
  guest/template. Ajuste de host (`isolcpus`, `nohz_full`, C-states/governor performance, pinning de
  vCPU) reduz jitter e o pior caso, não a mediana. Não afirme que está resolvido.
- Template construído antes da troca para o QEMU customizado: reconstrua (recomendado) ou remova as
  chaves antigas com `pnputil`/registro. A API também remove as chaves PCI antigas
  `SUBSYS_11001AF4` de cada clone antes da amostra.

### 9.2 Status da emulação C612/X99

O trabalho C612 não está publicado. O `mch` do Q35 não vira C612 só trocando IDs PCI: os IDs
do LPC (`8086:8d44`) e do SMBus (`8086:8d22`) inicializam, mas o SMBus não tem driver no
Windows (erro), e o ID da host bridge C612 (`8086:6f00`) faz o Windows e o WinRE pararem antes
de inicializar o display. Um MCHBAR dummy em `0xfedc0000` não mudou o resultado.

Um perfil C612 futuro precisa de uma host bridge/IIO emulada dedicada, não de um patch global
de IDs:

- um machine type derivado do Q35 com host bridge C612 (vendor/device/revision, MCHBAR,
  DMIBAR, PCIEXBAR, PAM/SMRAM e os registradores de memory controller que o Windows acessa);
- funções do PCH C612 (LPC, SMBus, SATA, xHCI) na mesma machine, com estratégia de driver para
  SMBus/SATA;
- ACPI MCFG/DMAR/DSDT e comportamento do OVMF correspondentes, validados com WinRE antes do
  template;
- sem passthrough de PCI. O Q35 continua o default até a nova machine bootar e passar nos
  checks de stealth.

### 9.3 Baseline do Pafish (Windows 10 LTSC 2021)

O `pafish64.exe` v0.6 foi executado no guest (headless, `pafish64.exe < nul`), com o resultado em
`pafish-out.txt`/`pafish.log`. Resumo:

- **Detecção de QEMU: tudo OK** — identificador SCSI, registro `SystemBiosVersion` e brand da CPU.
- **Bochs, VirtualBox, VMware, Sandboxie e Wine: tudo OK.**
- **Bit e vendor de hypervisor: OK.**
- **Tracejado, mas não específico de VM:** RDTSC forçando exit de VM; presença/movimento/clique/duplo
  clique de mouse (sem entrada de ponteiro numa execução headless); confirmação de diálogo/RTT (sem
  desktop interativo); uptime do sistema (o ambiente tinha acabado de bootar). Isso é esperado numa
  sessão QGA headless e serve de lembrete para rodar os testes interativos pelo console.

O `al-khaser` 1.1.0 é baixado pelo `download-tools.sh` para uma VM de validação separada; ele não
é copiado para o template de análise. Rode pelo console interativo (tem UI de console e `log.txt`)
para um baseline completo. Não é um gate de pass/fail; compare antes/depois e procure detecções
novas de QEMU/KVM.

Para um baseline mais amplo, rode [pafish](https://github.com/a0rtega/pafish) e
[al-khaser](https://github.com/LordNoteworthy/al-khaser) no guest e compare antes/depois. São
baselines, não prova.

A imagem Debian de QEMU de estoque fica como `apps/qemu-runner/Dockerfile.dist` para
referência/fallback. O build customizado é GPLv2; distribua o source e os patches junto da imagem (ou
uma oferta por escrito).

## 10. Troubleshooting

| Sintoma | Causa provável / correção |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sandbox/health` → `host-acessivel: false` | Runner fora do ar, `QEMU_RUNNER_URL` errado ou senha diferente |
| Checagem `template` falsa | `data/qemu/templates/windows.qcow2` ausente ou sem leitura para o uid 1000 |
| Log do runner `template ainda ausente` | Copie o template e o `OVMF_VARS.fd` para `QEMU_DATA_DIR/templates` |
| QEMU morre na hora | Veja `data/qemu/logs/<vmid>.log`; normalmente opção de device, OVMF ausente ou disco/controlador incompatível |
| `KVM acceleration is not available` / muito lento | `/dev/kvm` não exposto, sem virtualização aninhada, ou usuário fora do `KVM_GID` |
| Console abre, mas o noVNC falha | Senha/ticket VNC; veja logs do runner e da API; reinicie a sessão |
| Guest agent não roda | Driver VirtIO serial + QGA não instalados no template; `sc query qemu-ga` no guest |
| Sysmon com "formato inesperado" | Decodificação da saída do QGA; o runner deve devolver texto puro (não base64) para a API. Corrigido no runner atual; reconstrua |
| Upload da ISO 401 | Runner reiniciou com outra senha; o ticket é estável se a senha não mudou. Confira `QEMU_RUNNER_PASSWORD` nos dois lados |
| pcap com 0 pacotes | `QEMU_CAPTURE=false`, guest não inicializou a NIC, ou a sessão fechou antes do boot |
| `data/qemu` sem permissão | A pasta do host precisa ser gravável pelo uid 1000: `sudo chown -R 1000:1000 data/qemu` |
| Template Windows cai no shell UEFI | `OVMF_VARS.fd` ausente/ruim ou partição EFI sem entrada de boot; boote um ISO do Windows em reparo ou copie `bootmgfw.efi` para `\EFI\BOOT\BOOTX64.EFI` |
| Erro de backing file no `qemu-img create` | Formato/caminho do template; rode `qemu-img info` e confira `QEMU_TEMPLATE_PATH` |
| Windows mostra "Guest has not initialized the display" | Não troque os IDs PCI da VGA; o `1234:1111` de estoque é necessário para este template. A option ROM já é recompilada com strings neutras; não troque os IDs PCI. Um dispositivo/driver de display customizado seria o próximo passo |

Logs:

```bash
docker compose logs -f qemu-runner api
docker compose exec qemu-runner ls -l /var/lib/deeplook/vms
docker compose exec qemu-runner tail -100 /var/lib/deeplook/logs/<vmid>.log
```

O estado do runner fica em `data/qemu/state.json`; ele é reconciliado com o banco no boot da API
(`recoverStuckSessions` + `reconcileOrphans`). Apagar o state com VMs rodando não é recomendado;
pare o runner e limpe `vms/` se precisar de um reset duro.

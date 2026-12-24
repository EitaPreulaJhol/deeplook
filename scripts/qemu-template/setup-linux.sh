#!/bin/bash
# Prepara o template Linux do sandbox, dentro da VM (chamado pelo cloud-init na construcao).
#
# O Sysmon para Linux (Microsoft, eBPF) registra processos, conexoes e arquivos com os mesmos eventos
# do Windows: o DeepLook usa a mesma arvore, linha do tempo, comportamentos e regras. Por ser eBPF, a
# amostra nao se ve depurada (nada de ptrace/TracerPid). A auditoria do kernel completa o que ele nao
# registra: o fork sem exec, de todo daemon, a criacao de arquivo e parte das conexoes. O qemu-user-static roda binarios
# de ARM e MIPS, a maior parte do malware de roteador e camera.
#
# No fim, desliga. A sentinela DEEPLOOK-TEMPLATE-OK na serial diz que deu certo.
set -euxo pipefail
export DEBIAN_FRONTEND=noninteractive
. /etc/os-release

apt_get() { apt-get -o DPkg::Lock::Timeout=300 -o Acquire::Retries=3 "$@"; }

install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://packages.microsoft.com/keys/microsoft.asc -o /etc/apt/keyrings/microsoft.asc
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/microsoft.asc] https://packages.microsoft.com/ubuntu/$VERSION_ID/prod $VERSION_CODENAME main" \
  > /etc/apt/sources.list.d/microsoft-prod.list

dpkg --add-architecture i386
# Atras de um proxy, os repositorios por HTTPS (ha proxy que so aceita CONNECT); no fim, voltam.
SOURCES=/etc/apt/sources.list.d/ubuntu.sources
[ -z "${https_proxy:-}" ] || sed -i.orig 's#http://#https://#g' "$SOURCES"
apt_get update
# O modules-extra traz a e1000e, a placa de rede do runner.
apt_get install -y --no-install-recommends \
  qemu-guest-agent auditd sysmonforlinux "linux-modules-extra-$(uname -r)" \
  libc6:i386 libstdc++6:i386 qemu-user-static binfmt-support \
  python3 perl curl wget unzip netcat-openbsd net-tools cron ca-certificates

cat > /root/sysmon.xml <<'XML'
<Sysmon schemaversion="4.90">
  <EventFiltering>
    <RuleGroup name="" groupRelation="or"><ProcessCreate onmatch="exclude"/></RuleGroup>
    <RuleGroup name="" groupRelation="or">
      <NetworkConnect onmatch="exclude"><DestinationIp condition="begin with">127.</DestinationIp></NetworkConnect>
    </RuleGroup>
    <RuleGroup name="" groupRelation="or">
      <FileCreate onmatch="exclude">
        <TargetFilename condition="begin with">/proc/</TargetFilename>
        <TargetFilename condition="begin with">/sys/</TargetFilename>
        <TargetFilename condition="begin with">/run/systemd/</TargetFilename>
        <TargetFilename condition="begin with">/var/log/journal/</TargetFilename>
      </FileCreate>
    </RuleGroup>
    <RuleGroup name="" groupRelation="or"><FileDelete onmatch="exclude"/></RuleGroup>
    <RuleGroup name="" groupRelation="or"><RawAccessRead onmatch="exclude"/></RuleGroup>
    <RuleGroup name="" groupRelation="or"><ProcessAccess onmatch="exclude"/></RuleGroup>
    <RuleGroup name="" groupRelation="or"><ProcessTerminate onmatch="include"/></RuleGroup>
  </EventFiltering>
</Sysmon>
XML
sysmon -accepteula -i /root/sysmon.xml
rm -f /root/sysmon.xml
systemctl enable sysmon qemu-guest-agent || true

# Antes de qualquer servico, e ja registrando: no reinicio pedido na analise, o que a amostra deixou no
# cron ou no systemd nao pode rodar antes dele.
# A unidade do Sysmon espera o syslog, que sobe com os servicos: um ciclo, e o Sysmon nem subiria. Ele
# regrava a unidade a cada inicio, entao quem sai e o rsyslog: o diario ja guarda tudo.
systemctl disable --now rsyslog.service syslog.socket || true
install -d /etc/systemd/system/sysmon.service.d
cat > /etc/systemd/system/sysmon.service.d/early.conf <<'UNIT'
[Unit]
DefaultDependencies=no
After=sysinit.target
Before=basic.target shutdown.target
Conflicts=shutdown.target

[Service]
TimeoutStartSec=120
ExecStartPost=/bin/sh -c 'for i in $(seq 60); do journalctl -b -q -t sysmon -n 1 | grep -q . && exit 0; sleep 0.5; done; exit 0'
UNIT

# Auditoria: quem criou cada processo e cada arquivo, e quem se conectou. 0x40 e o O_CREAT.
cat > /etc/audit/rules.d/audit.rules <<'RULES'
-D
-c
-b 65536
--backlog_wait_time 0
-a never,exit -F exe=/usr/sbin/auditd
-a never,exit -F exe=/usr/lib/systemd/systemd-journald
-a always,exit -F arch=b64 -S clone,clone3,fork,vfork -k pr
-a always,exit -F arch=b32 -S clone,clone3,fork,vfork -k pr
-a always,exit -F arch=b64 -S connect -k ne
-a always,exit -F arch=b32 -S connect,socketcall -k ne
-a always,exit -F arch=b64 -S openat -F a2&0x40 -F success=1 -k fi
-a always,exit -F arch=b64 -S open -F a1&0x40 -F success=1 -k fi
-a always,exit -F arch=b64 -S creat,rename,renameat,renameat2,link,linkat,symlink,symlinkat -F success=1 -k fi
-a always,exit -F arch=b32 -S openat -F a2&0x40 -F success=1 -k fi
-a always,exit -F arch=b32 -S open -F a1&0x40 -F success=1 -k fi
-a always,exit -F arch=b32 -S creat,rename,renameat,renameat2,link,linkat,symlink,symlinkat -F success=1 -k fi
RULES
sed -i 's/^max_log_file = .*/max_log_file = 1024/; s/^max_log_file_action = .*/max_log_file_action = IGNORE/; s/^log_format = .*/log_format = RAW/; s/^flush = .*/flush = INCREMENTAL_ASYNC/; s/^freq = .*/freq = 20/' \
  /etc/audit/auditd.conf
systemctl enable auditd
# Sem uma segunda copia no diario.
systemctl mask systemd-journald-audit.socket

# Nada roda por conta propria no meio da analise.
systemctl disable --now unattended-upgrades apt-daily.timer apt-daily-upgrade.timer \
  motd-news.timer fwupd-refresh.timer man-db.timer 2>/dev/null || true
apt_get purge -y pollinate snapd unattended-upgrades ubuntu-pro-client landscape-common 2>/dev/null || true
apt_get autoremove -y --purge

# O diario em disco sobrevive ao reinicio pedido na analise.
install -d /var/log/journal /etc/systemd/journald.conf.d
printf '[Journal]\nStorage=persistent\nSystemMaxUse=512M\nRateLimitIntervalSec=0\n' \
  > /etc/systemd/journald.conf.d/sandbox.conf

# A placa de cada clone tem outro MAC: DHCP em qualquer uma.
rm -f /etc/netplan/*
cat > /etc/netplan/01-lan.yaml <<'YAML'
network:
  version: 2
  ethernets:
    lan:
      match: {name: "e*"}
      dhcp4: true
      dhcp6: false
YAML
chmod 600 /etc/netplan/01-lan.yaml
systemctl disable systemd-networkd-wait-online.service || true

hostnamectl set-hostname "${PERSONA_HOSTNAME:-web-01}"
sed -i "s/^127.0.1.1.*//" /etc/hosts
echo "127.0.1.1 ${PERSONA_HOSTNAME:-web-01}" >> /etc/hosts

# Rastros da construcao.
[ ! -f "$SOURCES.orig" ] || mv "$SOURCES.orig" "$SOURCES"
touch /etc/cloud/cloud-init.disabled
rm -rf /var/lib/cloud /var/log/cloud-init* /etc/apt/apt.conf.d/99build /usr/local/share/ca-certificates/build.crt
update-ca-certificates --fresh >/dev/null
apt_get clean
rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/* /root/.bash_history
journalctl --rotate || true
# O systemd recusa parar o auditd; ele sai com o sinal.
pkill -x auditd || true
sleep 1
rm -f /var/log/audit/*
journalctl --vacuum-time=1s || true
echo DEEPLOOK-TEMPLATE-OK > /dev/ttyS0
sync

# Windows analysis template setup.
#
# Runs once, at the first logon of the unattended Windows install. It installs the
# virtio-serial driver and the QEMU guest agent, installs Sysmon, moves the analysis
# tooling out of the guest, configures the LSA autologon and removes the build traces
# before the final shutdown.
#
# The two auxiliary ISOs must be attached:
#   - TOOLS     (this folder): Sysmon64.exe, sysmonconfig.xml, Autologon64.exe, persona.txt
#   - virtio-win-*.iso:        vioserial/w10/amd64 and guest-agent/qemu-ga-x86_64.msi

$ErrorActionPreference = 'Continue'
$persona = @{}
$log = Join-Path $env:WINDIR 'Temp\winsetup.log'
Start-Transcript -Path $log -Force | Out-Null

function Write-Step([string]$text) {
  # O Start-Transcript ja leva a tela para o log (e segura o arquivo).
  Write-Host ("[setup] " + $text)
}

function Find-Volume([string]$probe) {
  foreach ($volume in (Get-Volume -ErrorAction SilentlyContinue)) {
    if (-not $volume.DriveLetter) { continue }
    if (Test-Path -LiteralPath ($volume.DriveLetter + ':' + $probe)) { return $volume.DriveLetter }
  }
  return $null
}

function Read-Persona([string]$drive) {
  $values = @{}
  $file = $drive + ':\persona.txt'
  if (-not (Test-Path -LiteralPath $file)) { return $values }
  foreach ($line in (Get-Content -LiteralPath $file -ErrorAction SilentlyContinue)) {
    $pair = $line -split '=', 2
    if ($pair.Count -eq 2) { $values[$pair[0].Trim()] = $pair[1] }
  }
  return $values
}

Write-Step 'starting'

# ---- virtio-serial + QEMU guest agent -------------------------------------------------
$virtio = Find-Volume '\vioserial\w10\amd64\vioser.inf'
if ($virtio) {
  Write-Step ("virtio-win em " + $virtio + ":")
  $inf = $virtio + ':\vioserial\w10\amd64\vioser.inf'
  $p = Start-Process -FilePath 'pnputil.exe' -ArgumentList @('/add-driver', ('"' + $inf + '"'), '/install') -Wait -PassThru -NoNewWindow
  Write-Step ("pnputil vioserial: " + $p.ExitCode)
  $msi = $virtio + ':\guest-agent\qemu-ga-x86_64.msi'
  if (Test-Path -LiteralPath $msi) {
    $q = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', ('"' + $msi + '"'), '/qn', '/norestart') -Wait -PassThru -NoNewWindow
    Write-Step ("qemu-ga msi: " + $q.ExitCode)
  } else {
    Write-Step 'qemu-ga msi nao encontrado'
  }
  try {
    Set-Service -Name 'QEMU-GA' -DisplayName 'Dell Client Management Service' -ErrorAction Stop
    Write-Step 'servico do agente renomeado'
  } catch {
    Write-Step ('agente: nome do servico mantido: ' + $_.Exception.Message)
  }
} else {
  Write-Step 'ISO virtio-win nao encontrado (vioserial/qemu-ga nao instalados)'
}

# ---- Entrada automatica sem senha em texto claro --------------------------------------
# O Autologon guarda a senha no segredo LSA do Windows e remove o DefaultPassword.
# Se a ferramenta nao existir, o setup segue: o build avisa no log e a senha continua
# no Winlogon (situacao que o proximo build ainda precisa resolver).
$tools = Find-Volume '\persona.txt'
if ($tools) {
  $persona = Read-Persona $tools
  $autologon = $tools + ':\Autologon64.exe'
  if ($persona['USER'] -and $persona['PASSWORD'] -and (Test-Path -LiteralPath $autologon)) {
    $al = Start-Process -FilePath $autologon `
      -ArgumentList @('/accepteula', $persona['USER'], $env:COMPUTERNAME, $persona['PASSWORD']) `
      -Wait -PassThru -NoNewWindow
    if ($al.ExitCode -eq 0) {
      Remove-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon' `
        -Name DefaultPassword -ErrorAction SilentlyContinue
      Write-Step 'autologon configurado no segredo LSA'
    } else {
      Write-Step ('autologon falhou: ' + $al.ExitCode)
    }
  } else {
    Write-Step 'Autologon64.exe ou persona.txt ausente; autologon em texto claro mantido'
  }
} else {
  Write-Step 'persona.txt nao encontrado; autologon em texto claro mantido'
}

# ---- Sysmon ---------------------------------------------------------------------------
# O instalador do Sysmon copia o binario para C:\Windows e o servico fica protegido; renomear
# servico/caminho exige um coletor ETW proprio. A configuracao fica num caminho generico e e
# mantida: o Sysmon a usa na inicializacao, e o restante do build nao deixa C:\Tools.
$tools = Find-Volume '\Sysmon64.exe'
if ($tools) {
  Write-Step ("ferramentas em " + $tools + ":")
  $dir = 'C:\ProgramData\Microsoft\Windows\SystemData\WindowsMonitor'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $cfg = Join-Path $dir 'monitor.dat'
  Copy-Item -LiteralPath ($tools + ':\sysmonconfig.xml') -Destination $cfg -Force
  $s = Start-Process -FilePath ($tools + ':\Sysmon64.exe') -ArgumentList @('-accepteula', '-i', ('"' + $cfg + '"')) -Wait -PassThru -NoNewWindow
  Write-Step ('sysmon install: ' + $s.ExitCode)
  $task = 'Microsoft\Windows\Monitoring\WindowsMonitor'
  & schtasks.exe /delete /tn 'DeepLook\Sysmon' /f 2>&1 | Out-Null
  & schtasks.exe /create /tn $task /tr 'sc.exe start Sysmon64' /sc onstart /delay 0000:30 /ru SYSTEM /rl HIGHEST /f 2>&1 | Out-Null
  Write-Step 'servico de monitoramento instalado'
} else {
  Write-Step 'ISO de ferramentas nao encontrado (Sysmon nao instalado)'
}

# ---- Programas extras (pasta extras do ISO de ferramentas) ------------------------------
# Um documento so abre com um leitor instalado, e um link, com um navegador.
$extras = Find-Volume '\extras'
if ($extras) {
  foreach ($file in (Get-ChildItem -LiteralPath ($extras + ':\extras') -File | Sort-Object Name)) {
    if ($file.Extension -notin '.msi', '.exe') { continue }
    $argFile = $file.FullName + '.args'
    $extra = if (Test-Path -LiteralPath $argFile) { (Get-Content -LiteralPath $argFile -Raw).Trim() } else { $null }
    if ($file.Extension -eq '.msi') {
      $p = Start-Process -FilePath 'msiexec.exe' -ArgumentList ('/i "' + $file.FullName + '" /qn /norestart ' + $extra) -PassThru
    } else {
      if (-not $extra) { $extra = '/S' }
      $p = Start-Process -FilePath $file.FullName -ArgumentList $extra -PassThru
    }
    # Um instalador que abre uma janela nao segura o resto para sempre.
    if ($p.WaitForExit(20 * 60 * 1000)) { Write-Step ($file.Name + ': ' + $p.ExitCode) } else { Write-Step ($file.Name + ': nao terminou em 20 min') }
  }
}

# ---- Defender: nao enviar amostras, nao apagar a amostra durante a analise --------------
try {
  Set-MpPreference -MAPSReporting Disabled -SubmitSamplesConsent NeverSend -ErrorAction SilentlyContinue
  Set-MpPreference -DisableRealtimeMonitoring $true -ErrorAction SilentlyContinue
  # O Set-MpPreference volta atras sozinho; a politica fica.
  $wd = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows Defender'
  New-Item -Path "$wd\Real-Time Protection" -Force | Out-Null
  Set-ItemProperty -Path $wd -Name DisableAntiSpyware -Type DWord -Value 1
  foreach ($n in 'DisableRealtimeMonitoring', 'DisableBehaviorMonitoring', 'DisableOnAccessProtection', 'DisableScanOnRealtimeEnable', 'DisableIOAVProtection') {
    Set-ItemProperty -Path "$wd\Real-Time Protection" -Name $n -Type DWord -Value 1
  }
  Write-Step 'Defender ajustado'
} catch {
  Write-Step ('Defender: ' + $_.Exception.Message)
}

# ---- Windows Update desligado (o template nao muda sozinho) ----------------------------
$wu = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU'
New-Item -Path $wu -Force | Out-Null
Set-ItemProperty -Path $wu -Name NoAutoUpdate -Type DWord -Value 1
$wu2 = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update'
New-Item -Path $wu2 -Force | Out-Null
Set-ItemProperty -Path $wu2 -Name AUOptions -Type DWord -Value 1
Write-Step 'Windows Update desligado'

# ---- Energia, fuso e rede --------------------------------------------------------------
& powercfg.exe /hibernate off 2>&1 | Out-Null
& powercfg.exe /setactive 8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c 2>&1 | Out-Null
if ($persona['TIMEZONE']) { & tzutil.exe /s $persona['TIMEZONE'] 2>&1 | Out-Null }
# Sem o painel que pergunta se a rede e publica: ele cobriria a tela da analise.
New-Item -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\Network\NewNetworkWindowOff' -Force | Out-Null
try {
  Get-NetConnectionProfile -ErrorAction SilentlyContinue | Set-NetConnectionProfile -NetworkCategory Private -ErrorAction SilentlyContinue
} catch {}

# ---- Limpeza dos rastros do build ------------------------------------------------------
Stop-Transcript | Out-Null
Remove-Item -LiteralPath $log -Force -ErrorAction SilentlyContinue
foreach ($path in @(
  'C:\Windows\Panther',
  'C:\Windows\Setup\Scripts',
  'C:\Windows\System32\Sysprep\Panther',
  'C:\Tools'
)) {
  Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction SilentlyContinue
}
Remove-Item -Path (Join-Path $env:WINDIR 'Temp\*') -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -Path (Join-Path $env:USERPROFILE 'AppData\Local\Temp\*') -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath (Join-Path $env:APPDATA 'Microsoft\Windows\PowerShell\PSReadLine\ConsoleHost_history.txt') -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath (Join-Path $env:LOCALAPPDATA 'Microsoft\Windows\PowerShell\PSReadLine\ConsoleHost_history.txt') -Force -ErrorAction SilentlyContinue
foreach ($prefix in @('SYSMON*', 'QEMU-GA*', 'PAFISH*', 'AL-KHASER*', 'STEALTH*', 'SETUP*')) {
  Get-ChildItem -LiteralPath (Join-Path $env:WINDIR 'Prefetch') -Filter $prefix -ErrorAction SilentlyContinue |
    Remove-Item -Force -ErrorAction SilentlyContinue
}
foreach ($dir in @(
  (Join-Path $env:APPDATA 'Microsoft\Windows\Recent'),
  (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu')
)) {
  Get-ChildItem -LiteralPath $dir -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '(?i)(setup|sysmon|qemu|stealth|pafish|khaser)' } |
    Remove-Item -Force -ErrorAction SilentlyContinue
}
& wevtutil.exe cl 'Microsoft-Windows-Sysmon/Operational' 2>&1 | Out-Null

$stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
Set-Content -Path (Join-Path $env:WINDIR 'Temp\winsetup.done') -Value ('ready ' + $stamp) -Encoding ASCII
Write-Host '[setup] pronto; reiniciando'

# Reinicia para o driver e o servico do agente subirem limpos. O build script espera o QGA.
& shutdown.exe /r /t 10 /f /c 'Windows setup' 2>&1 | Out-Null

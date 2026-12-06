# DeepLook QEMU template setup.
#
# Runs once, at the first logon of the unattended Windows install. It installs the
# virtio-serial driver and the QEMU guest agent, installs Sysmon, disables the
# noisy/undesired Windows behaviour and reboots. The build script waits for the
# guest agent and for C:\deeplook-ready.txt after the reboot.
#
# The two auxiliary ISOs must be attached:
#   - DEEPLOOK  (this folder): Sysmon64.exe, sysmonconfig.xml, sysmon.bat
#   - virtio-win-*.iso:        vioserial/w10/amd64 and guest-agent/qemu-ga-x86_64.msi

$ErrorActionPreference = 'Continue'
Start-Transcript -Path 'C:\deeplook-setup.log' -Force | Out-Null

function Write-Step([string]$text) {
  Write-Host ("[deeplook] " + $text)
  Add-Content -Path 'C:\deeplook-setup.log' -Value ("[deeplook] " + $text)
}

function Find-Volume([string]$probe) {
  foreach ($volume in (Get-Volume -ErrorAction SilentlyContinue)) {
    if (-not $volume.DriveLetter) { continue }
    if (Test-Path -LiteralPath ($volume.DriveLetter + ':' + $probe)) { return $volume.DriveLetter }
  }
  return $null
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
} else {
  Write-Step 'ISO virtio-win nao encontrado (vioserial/qemu-ga nao instalados)'
}

# ---- Sysmon ---------------------------------------------------------------------------
$tools = Find-Volume '\Sysmon64.exe'
if ($tools) {
  Write-Step ("ferramentas em " + $tools + ":")
  $dir = 'C:\Tools\Sysmon'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  Copy-Item -LiteralPath ($tools + ':\Sysmon64.exe') -Destination $dir -Force
  Copy-Item -LiteralPath ($tools + ':\sysmonconfig.xml') -Destination $dir -Force
  Copy-Item -LiteralPath ($tools + ':\sysmon.bat') -Destination $dir -Force
  $checkDir = 'C:\Tools\DeepLook'
  New-Item -ItemType Directory -Force -Path $checkDir | Out-Null
  if (Test-Path -LiteralPath ($tools + ':\stealth-check.exe')) {
    Copy-Item -LiteralPath ($tools + ':\stealth-check.exe') -Destination $checkDir -Force
  }
  $baselineDir = 'C:\Tools\DeepLook\Stealth'
  New-Item -ItemType Directory -Force -Path $baselineDir | Out-Null
  foreach ($tool in 'pafish64.exe', 'al-khaser_x64.exe') {
    if (Test-Path -LiteralPath ($tools + ':\' + $tool)) {
      Copy-Item -LiteralPath ($tools + ':\' + $tool) -Destination $baselineDir -Force
    }
  }
  $task = 'DeepLook\Sysmon'
  & schtasks.exe /create /tn $task /tr ('"' + $dir + '\sysmon.bat"') /sc onstart /delay 0000:30 /ru SYSTEM /rl HIGHEST /f 2>&1 | Out-Null
  & schtasks.exe /run /tn $task 2>&1 | Out-Null
  Write-Step 'tarefa do Sysmon criada e iniciada'
} else {
  Write-Step 'ISO de ferramentas nao encontrado (Sysmon nao instalado)'
}

# ---- Defender: nao enviar amostras, nao apagar a amostra durante a analise --------------
try {
  Set-MpPreference -MAPSReporting Disabled -SubmitSamplesConsent NeverSend -ErrorAction SilentlyContinue
  Set-MpPreference -DisableRealtimeMonitoring $true -ErrorAction SilentlyContinue
  Set-MpPreference -DisableCloudProtection $true -ErrorAction SilentlyContinue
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
& tzutil.exe /s 'Eastern Standard Time' 2>&1 | Out-Null
try {
  Get-NetConnectionProfile -ErrorAction SilentlyContinue | Set-NetConnectionProfile -NetworkCategory Private -ErrorAction SilentlyContinue
} catch {}

# ---- Limpeza e sentinela ---------------------------------------------------------------
Remove-Item -Path 'C:\Windows\Temp\*' -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -Path 'C:\Users\analyst\AppData\Local\Temp\*' -Recurse -Force -ErrorAction SilentlyContinue
$stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
Set-Content -Path 'C:\deeplook-ready.txt' -Value ('ready ' + $stamp) -Encoding ASCII
Write-Step 'pronto; reiniciando'
Stop-Transcript | Out-Null

# Reinicia para o driver e o servico do agente subirem limpos. O build script espera o QGA.
& shutdown.exe /r /t 10 /f /c 'DeepLook template setup' 2>&1 | Out-Null

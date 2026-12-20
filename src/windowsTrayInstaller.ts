function sanitizeOrigin(origin: string): string {
  const trimmed = origin.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[A-Za-z0-9._:-]{1,255}$/.test(trimmed)) {
    throw new Error('Endereço da Central inválido');
  }
  return trimmed;
}

function buildTrayPowerShellScript(defaultOrigin: string): string {
  return `# Smart PDV Alarme — Aplicativo de Bandeja (Relogio do Windows)
# Conecta automaticamente a Central e toca a campainha fina nas caixas de som.
$ErrorActionPreference = 'SilentlyContinue'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName Microsoft.VisualBasic

try {
  [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12 -bor 12288
} catch {
  [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
}

$createdNew = $false
$script:mutex = New-Object System.Threading.Mutex($true, 'Global\\SmartPDV_TrayAlarm_v1', [ref]$createdNew)
if (-not $createdNew) {
  exit 0
}

$script:appDir = Join-Path $env:LOCALAPPDATA 'SmartPDV-Alarme'
if (-not (Test-Path $script:appDir)) {
  New-Item -ItemType Directory -Path $script:appDir -Force | Out-Null
}
$script:configPath = Join-Path $script:appDir 'config.txt'
$script:defaultOrigin = '${defaultOrigin}'

function Get-CentralOrigin {
  if (Test-Path $script:configPath) {
    $raw = (Get-Content -Path $script:configPath -Raw -Encoding UTF8).Trim().TrimEnd('/')
    if ($raw -match '^https?://[A-Za-z0-9._:-]{1,255}$') {
      return $raw
    }
  }
  return $script:defaultOrigin
}

function Save-CentralOrigin([string]$url) {
  $clean = $url.Trim().TrimEnd('/')
  if ($clean -match '^https?://[A-Za-z0-9._:-]{1,255}$') {
    [System.IO.File]::WriteAllText($script:configPath, $clean, (New-Object System.Text.UTF8Encoding($false)))
    return $clean
  }
  return $null
}

$script:centralOrigin = Get-CentralOrigin
$script:armed = $true
$script:connected = $false
$script:pendingNumbers = @()
$script:knownPendingKey = ''
$script:blinkToggle = $false

function New-BellIcon([System.Drawing.Color]$fillColor, [System.Drawing.Color]$ringColor) {
  $bmp = New-Object System.Drawing.Bitmap(32, 32)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)

  $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(240, 12, 21, 34))
  $g.FillEllipse($bgBrush, 1, 1, 30, 30)
  $ringPen = New-Object System.Drawing.Pen($ringColor, 2.2)
  $g.DrawEllipse($ringPen, 2, 2, 28, 28)

  $bellBrush = New-Object System.Drawing.SolidBrush($fillColor)
  $g.FillEllipse($bellBrush, 14, 5, 4, 4)
  $g.FillPie($bellBrush, 9, 8, 14, 14, 180, 180)
  $pts = [System.Drawing.PointF[]]@(
    (New-Object System.Drawing.PointF(9, 15)),
    (New-Object System.Drawing.PointF(23, 15)),
    (New-Object System.Drawing.PointF(25, 22)),
    (New-Object System.Drawing.PointF(7, 22))
  )
  $g.FillPolygon($bellBrush, $pts)
  $g.FillRectangle($bellBrush, 6, 21, 20, 2)
  $g.FillEllipse($bellBrush, 13, 23, 6, 4)

  $bgBrush.Dispose()
  $ringPen.Dispose()
  $bellBrush.Dispose()
  $g.Dispose()
  return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}

function New-FineBellWavBytes {
  $sampleRate = 22050
  $durationSec = 1.15
  $numSamples = [int]($sampleRate * $durationSec)
  $dataSize = $numSamples * 2
  $ms = New-Object System.IO.MemoryStream(44 + $dataSize)
  $bw = New-Object System.IO.BinaryWriter($ms)

  $bw.Write([System.Text.Encoding]::ASCII.GetBytes('RIFF'))
  $bw.Write([int](36 + $dataSize))
  $bw.Write([System.Text.Encoding]::ASCII.GetBytes('WAVE'))
  $bw.Write([System.Text.Encoding]::ASCII.GetBytes('fmt '))
  $bw.Write([int]16)
  $bw.Write([int16]1)
  $bw.Write([int16]1)
  $bw.Write([int]$sampleRate)
  $bw.Write([int]($sampleRate * 2))
  $bw.Write([int16]2)
  $bw.Write([int16]16)
  $bw.Write([System.Text.Encoding]::ASCII.GetBytes('data'))
  $bw.Write([int]$dataSize)

  $twoPi = 2.0 * [Math]::PI
  for ($i = 0; $i -lt $numSamples; $i++) {
    $t = $i / [double]$sampleRate
    $val = 0.0

    # Primeiro toque da campainha fina (2093 Hz)
    if ($t -ge 0.0 -and $t -lt 0.78) {
      $env1 = if ($t -lt 0.008) { $t / 0.008 } else { [Math]::Exp(-6.2 * ($t - 0.008)) }
      $env2 = [Math]::Exp(-10.5 * $t)
      $env3 = [Math]::Exp(-16.0 * $t)
      $val += 0.55 * $env1 * [Math]::Sin($twoPi * 2093.0 * $t)
      $val += 0.24 * $env2 * [Math]::Sin($twoPi * 4228.0 * $t)
      $val += 0.10 * $env3 * [Math]::Sin($twoPi * 6300.0 * $t)
    }

    # Segundo toque da campainha fina (2637 Hz)
    $t2 = $t - 0.28
    if ($t2 -ge 0.0 -and $t2 -lt 0.85) {
      $env1b = if ($t2 -lt 0.008) { $t2 / 0.008 } else { [Math]::Exp(-5.5 * ($t2 - 0.008)) }
      $env2b = [Math]::Exp(-9.5 * $t2)
      $env3b = [Math]::Exp(-15.0 * $t2)
      $val += 0.60 * $env1b * [Math]::Sin($twoPi * 2637.0 * $t2)
      $val += 0.25 * $env2b * [Math]::Sin($twoPi * 5326.0 * $t2)
      $val += 0.11 * $env3b * [Math]::Sin($twoPi * 7937.0 * $t2)
    }

    if ($val -gt 0.96) { $val = 0.96 }
    if ($val -lt -0.96) { $val = -0.96 }
    $bw.Write([int16]([Math]::Round($val * 31000.0)))
  }

  $bw.Flush()
  $bytes = $ms.ToArray()
  $bw.Dispose()
  $ms.Dispose()
  return ,$bytes
}

$script:iconGreen  = New-BellIcon ([System.Drawing.Color]::FromArgb(82, 255, 118)) ([System.Drawing.Color]::FromArgb(82, 255, 118))
$script:iconRed    = New-BellIcon ([System.Drawing.Color]::FromArgb(255, 71, 87)) ([System.Drawing.Color]::FromArgb(255, 71, 87))
$script:iconYellow = New-BellIcon ([System.Drawing.Color]::FromArgb(255, 235, 90)) ([System.Drawing.Color]::FromArgb(255, 71, 87))
$script:iconGray   = New-BellIcon ([System.Drawing.Color]::FromArgb(148, 163, 184)) ([System.Drawing.Color]::FromArgb(100, 116, 139))
$script:bellWavBytes = New-FineBellWavBytes

function Play-FineBell {
  try {
    $stream = New-Object System.IO.MemoryStream(,$script:bellWavBytes)
    $player = New-Object System.Media.SoundPlayer($stream)
    $player.Play()
  } catch {
    [System.Media.SystemSounds]::Exclamation.Play()
  }
}

# Tray Icon & Menu junto ao relogio
$script:tray = New-Object System.Windows.Forms.NotifyIcon
$script:tray.Icon = $script:iconGray
$script:tray.Text = 'Smart PDV Alarme - Conectando...'
$script:tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$script:statusItem = New-Object System.Windows.Forms.ToolStripMenuItem('Conectando a Central...')
$script:statusItem.Enabled = $false

$script:armItem = New-Object System.Windows.Forms.ToolStripMenuItem('Campainha ativa')
$script:armItem.Checked = $true

$testItem = New-Object System.Windows.Forms.ToolStripMenuItem('Testar campainha na caixa de som')
$configItem = New-Object System.Windows.Forms.ToolStripMenuItem('Trocar endereco da Central...')
$openItem = New-Object System.Windows.Forms.ToolStripMenuItem('Abrir Central no navegador')
$exitItem = New-Object System.Windows.Forms.ToolStripMenuItem('Sair do Alarme')

$menu.Items.Add($script:statusItem) | Out-Null
$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null
$menu.Items.Add($script:armItem) | Out-Null
$menu.Items.Add($testItem) | Out-Null
$menu.Items.Add($configItem) | Out-Null
$menu.Items.Add($openItem) | Out-Null
$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null
$menu.Items.Add($exitItem) | Out-Null
$script:tray.ContextMenuStrip = $menu

# WebSocket State Machine
$script:ws = $null
$script:wsState = 'idle' # idle | connecting | open
$script:connectTask = $null
$script:recvTask = $null
$script:recvBuffer = New-Object byte[] 65536
$script:msgStream = New-Object System.IO.MemoryStream
$script:nextReconnectAt = [DateTime]::MinValue
$script:lastPingAt = [DateTime]::UtcNow

function Send-WsJson([hashtable]$obj) {
  if ($null -eq $script:ws -or $script:ws.State -ne [System.Net.WebSockets.WebSocketState]::Open) {
    return
  }
  try {
    $json = $obj | ConvertTo-Json -Compress
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    $seg = New-Object System.ArraySegment[byte](,$bytes)
    $null = $script:ws.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, [System.Threading.CancellationToken]::None)
  } catch {
  }
}

function Close-Ws {
  $script:connected = $false
  $script:wsState = 'idle'
  $script:connectTask = $null
  $script:recvTask = $null
  $script:msgStream.SetLength(0)
  if ($null -ne $script:ws) {
    try { $script:ws.Dispose() } catch {}
    $script:ws = $null
  }
  $script:nextReconnectAt = [DateTime]::UtcNow.AddSeconds(3)
  Update-TrayUi
}

function Update-TrayUi {
  if (-not $script:connected) {
    $script:tray.Icon = $script:iconGray
    $script:tray.Text = 'Smart PDV Alarme - Reconectando...'
    $script:statusItem.Text = 'Reconectando a Central...'
    return
  }

  if ($script:pendingNumbers.Count -gt 0) {
    $labels = ($script:pendingNumbers | ForEach-Object { 'PDV ' + ('{0:D2}' -f [int]$_) }) -join ', '
    $script:tray.Icon = if ($script:blinkToggle) { $script:iconYellow } else { $script:iconRed }
    $tip = "URGENCIA: $labels chamando!"
    if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
    $script:tray.Text = $tip
    $script:statusItem.Text = "CHAMANDO: $labels"
  } elseif (-not $script:armed) {
    $script:tray.Icon = $script:iconGray
    $script:tray.Text = 'Smart PDV Alarme - Silenciado'
    $script:statusItem.Text = 'Conectado (campainha silenciada)'
  } else {
    $script:tray.Icon = $script:iconGreen
    $script:tray.Text = 'Smart PDV Alarme - Conectado'
    $script:statusItem.Text = 'Conectado - Aguardando chamados'
  }
}

function Handle-ServerMessage([string]$rawJson) {
  try {
    $data = $rawJson | ConvertFrom-Json
  } catch {
    return
  }
  if ($data.type -eq 'pong') { return }
  if ($data.type -eq 'alarm_test') {
    Play-FineBell
    return
  }
  if ($data.type -eq 'state') {
    $pending = @()
    $keyParts = @()
    foreach ($p in $data.pdvs) {
      if ($p.online -and $p.pending) {
        $pending += [int]$p.number
        $keyParts += "$($p.number):$($p.requested_at)"
      }
    }
    $newKey = ($keyParts | Sort-Object) -join '|'
    $hadNew = ($pending.Count -gt 0) -and ($newKey -ne $script:knownPendingKey)
    $script:pendingNumbers = $pending
    $script:knownPendingKey = $newKey

    if ($hadNew -and $script:armed) {
      Play-FineBell
      $labels = ($pending | ForEach-Object { 'PDV ' + ('{0:D2}' -f [int]$_) }) -join ', '
      $script:tray.BalloonTipTitle = 'Liberacao Solicitada (F11)'
      $script:tray.BalloonTipText = "$labels precisa de liberacao agora."
      $script:tray.BalloonTipIcon = [System.Windows.Forms.ToolTipIcon]::Warning
      $script:tray.ShowBalloonTip(5000)
    }
    Update-TrayUi
  }
}

# Menu Handlers
$script:armItem.Add_Click({
  $script:armed = -not $script:armed
  $script:armItem.Checked = $script:armed
  Send-WsJson @{ type = 'alarm_status'; alarmActive = $script:armed }
  if ($script:armed) { Play-FineBell }
  Update-TrayUi
})

$testItem.Add_Click({
  Play-FineBell
})

$configItem.Add_Click({
  $inputUrl = [Microsoft.VisualBasic.Interaction]::InputBox(
    'Informe o endereco da Central (ex: http://192.168.1.10:3000):',
    'Endereco da Central Smart PDV',
    $script:centralOrigin
  )
  if (-not [string]::IsNullOrWhiteSpace($inputUrl)) {
    $saved = Save-CentralOrigin $inputUrl
    if ($null -ne $saved) {
      $script:centralOrigin = $saved
      Close-Ws
      $script:nextReconnectAt = [DateTime]::MinValue
    } else {
      [System.Windows.Forms.MessageBox]::Show('Endereco invalido. Use http://IP:3000 ou https://...', 'Smart PDV Alarme') | Out-Null
    }
  }
})

$openItem.Add_Click({
  Start-Process $script:centralOrigin
})

$exitItem.Add_Click({
  $script:tray.Visible = $false
  $script:tray.Dispose()
  Close-Ws
  [System.Windows.Forms.Application]::Exit()
})

$script:tray.Add_DoubleClick({
  Play-FineBell
})

# Timers
$wsTimer = New-Object System.Windows.Forms.Timer
$wsTimer.Interval = 120
$wsTimer.Add_Tick({
  if ($script:wsState -eq 'idle') {
    if ([DateTime]::UtcNow -lt $script:nextReconnectAt) { return }
    try {
      $wsUrl = ($script:centralOrigin -replace '^https://', 'wss://' -replace '^http://', 'ws://') + '/dashboard'
      $script:ws = New-Object System.Net.WebSockets.ClientWebSocket
      $script:ws.Options.KeepAliveInterval = [TimeSpan]::FromSeconds(15)
      $script:connectTask = $script:ws.ConnectAsync([Uri]$wsUrl, [System.Threading.CancellationToken]::None)
      $script:wsState = 'connecting'
    } catch {
      Close-Ws
    }
    return
  }

  if ($script:wsState -eq 'connecting') {
    if (-not $script:connectTask.IsCompleted) { return }
    if ($script:connectTask.IsFaulted -or $script:connectTask.IsCanceled -or $script:ws.State -ne [System.Net.WebSockets.WebSocketState]::Open) {
      Close-Ws
      return
    }
    $script:wsState = 'open'
    $script:connected = $true
    $script:lastPingAt = [DateTime]::UtcNow
    Send-WsJson @{
      type = 'hello'
      name = 'PC Caixa de Som'
      deviceType = 'desktop'
      control = $false
      alarmActive = $script:armed
    }
    $seg = New-Object System.ArraySegment[byte](,$script:recvBuffer)
    $script:recvTask = $script:ws.ReceiveAsync($seg, [System.Threading.CancellationToken]::None)
    Update-TrayUi
    return
  }

  if ($script:wsState -eq 'open') {
    if (([DateTime]::UtcNow - $script:lastPingAt).TotalSeconds -ge 15) {
      $script:lastPingAt = [DateTime]::UtcNow
      Send-WsJson @{ type = 'ping' }
    }
    if ($null -eq $script:recvTask -or -not $script:recvTask.IsCompleted) { return }
    if ($script:recvTask.IsFaulted -or $script:recvTask.IsCanceled) {
      Close-Ws
      return
    }
    try {
      $res = $script:recvTask.Result
      if ($res.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) {
        Close-Ws
        return
      }
      if ($res.Count -gt 0) {
        $script:msgStream.Write($script:recvBuffer, 0, $res.Count)
      }
      if ($res.EndOfMessage) {
        $text = [System.Text.Encoding]::UTF8.GetString($script:msgStream.ToArray())
        $script:msgStream.SetLength(0)
        if ($text) { Handle-ServerMessage $text }
      }
      $seg = New-Object System.ArraySegment[byte](,$script:recvBuffer)
      $script:recvTask = $script:ws.ReceiveAsync($seg, [System.Threading.CancellationToken]::None)
    } catch {
      Close-Ws
    }
  }
})

$alarmTimer = New-Object System.Windows.Forms.Timer
$alarmTimer.Interval = 3500
$alarmTimer.Add_Tick({
  if ($script:armed -and $script:connected -and $script:pendingNumbers.Count -gt 0) {
    Play-FineBell
  }
})

$blinkTimer = New-Object System.Windows.Forms.Timer
$blinkTimer.Interval = 500
$blinkTimer.Add_Tick({
  if ($script:pendingNumbers.Count -gt 0) {
    $script:blinkToggle = -not $script:blinkToggle
    Update-TrayUi
  }
})

$wsTimer.Start()
$alarmTimer.Start()
$blinkTimer.Start()

$script:tray.BalloonTipTitle = 'Smart PDV Alarme instalado!'
$script:tray.BalloonTipText = 'Conectando a Central. O icone fica aqui junto ao relogio.'
$script:tray.ShowBalloonTip(3500)

[System.Windows.Forms.Application]::Run()
`;
}

export function buildWindowsTrayInstallerCmd(rawOrigin: string): string {
  const origin = sanitizeOrigin(rawOrigin);
  const psScript = buildTrayPowerShellScript(origin);
  const b64 = Buffer.from(psScript, 'utf-8').toString('base64');

  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += 96) {
    chunks.push(b64.slice(i, i + 96));
  }
  const writeB64Lines = chunks.map((line) => `>>"%B64FILE%" echo ${line}`).join('\r\n');

  const bootstrapPs = [
    `$dir = Join-Path $env:LOCALAPPDATA 'SmartPDV-Alarme'`,
    `Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*SmartPDV-Alarme.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
    `$b64Path = Join-Path $dir 'payload.b64'`,
    `$b64 = (Get-Content -Path $b64Path -Raw) -replace '\\s', ''`,
    `$txt = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))`,
    `$psPath = Join-Path $dir 'SmartPDV-Alarme.ps1'`,
    `[System.IO.File]::WriteAllText($psPath, $txt, (New-Object System.Text.UTF8Encoding($true)))`,
    `[System.IO.File]::WriteAllText((Join-Path $dir 'config.txt'), '${origin}', (New-Object System.Text.UTF8Encoding($false)))`,
    `Remove-Item $b64Path -Force -ErrorAction SilentlyContinue`,
    `$vbsPath = Join-Path $dir 'Iniciar-SmartPDV-Alarme.vbs'`,
    `$vbsLines = @('Set sh = CreateObject("WScript.Shell")', ('sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""' + $psPath + '""", 0, False'))`,
    `[System.IO.File]::WriteAllText($vbsPath, ($vbsLines -join [Environment]::NewLine), [System.Text.Encoding]::Default)`,
    `$wsh = New-Object -ComObject WScript.Shell`,
    `$startup = Join-Path ([Environment]::GetFolderPath('Startup')) 'SmartPDV-Alarme.lnk'`,
    `$sc1 = $wsh.CreateShortcut($startup); $sc1.TargetPath = 'wscript.exe'; $sc1.Arguments = '"' + $vbsPath + '"'; $sc1.WorkingDirectory = $dir; $sc1.Save()`,
    `$desktop = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Smart PDV Alarme.lnk'`,
    `$sc2 = $wsh.CreateShortcut($desktop); $sc2.TargetPath = 'wscript.exe'; $sc2.Arguments = '"' + $vbsPath + '"'; $sc2.WorkingDirectory = $dir; $sc2.Save()`,
  ].join('\n');

  const encodedBootstrap = Buffer.from(bootstrapPs, 'utf16le').toString('base64');

  const lines = [
    '@echo off',
    'setlocal',
    'title Instalando Smart PDV Alarme (Relogio do Windows)',
    'echo ============================================================',
    'echo   Instalando Smart PDV Alarme junto ao relogio do Windows',
    'echo ============================================================',
    'echo.',
    'set "INSTALL_DIR=%LOCALAPPDATA%\\SmartPDV-Alarme"',
    'if not exist "%INSTALL_DIR%" mkdir "%INSTALL_DIR%"',
    'set "B64FILE=%INSTALL_DIR%\\payload.b64"',
    'del /q "%B64FILE%" 2>nul',
    writeB64Lines,
    `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodedBootstrap}`,
    'start "" wscript.exe "%INSTALL_DIR%\\Iniciar-SmartPDV-Alarme.vbs"',
    'echo.',
    'echo Instalacao concluida! O icone do sino ja apareceu junto ao relogio.',
    'echo Ele tambem iniciara automaticamente quando o Windows ligar.',
    'echo.',
    'timeout /t 4 >nul',
    'endlocal',
  ];

  return lines.join('\r\n') + '\r\n';
}

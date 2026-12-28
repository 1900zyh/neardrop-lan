param(
  [switch]$CheckOnly,
  [switch]$Repair,
  [string]$Port = '',
  [string]$ExpectedNode = '',
  [int]$ExpectedPid = 0,
  [string]$StoreDirectory = ''
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) }
catch { # A hidden process started by the Windows tray may not have a console.
}
$apply = $Repair -and -not $CheckOnly
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$elevated = [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$state = [ordered]@{ configured = $false; elevated = $elevated; program = ''; port = 0; ruleName = '' }

# Match launcher.js's per-store control pipe. A portable install needs no system Node.js.
function Read-NearDropStatus([string]$Directory) {
  if (-not (Test-Path -LiteralPath $Directory -PathType Container)) { return }
  $directoryPath = (Get-Item -LiteralPath $Directory).FullName.ToLowerInvariant()
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $hash = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($directoryPath)) }
  finally { $sha.Dispose() }
  $name = 'neardrop-' + [BitConverter]::ToString($hash).Replace('-', '').ToLowerInvariant()
  $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $name, [IO.Pipes.PipeDirection]::InOut,
    [IO.Pipes.PipeOptions]::Asynchronous, [Security.Principal.TokenImpersonationLevel]::Identification)
  try {
    try { $pipe.Connect(400) } catch [TimeoutException] { return }
    # HTTP/1.0 with connection close keeps the small status response unchunked.
    $request = [Text.Encoding]::ASCII.GetBytes("GET / HTTP/1.0`r`nHost: localhost`r`nConnection: close`r`n`r`n")
    $pipe.Write($request, 0, $request.Length)
    $reader = [IO.StreamReader]::new($pipe)
    $read = $reader.ReadToEndAsync()
    if (-not $read.Wait(3000)) { throw '快船服务响应超时，请重启快船后重试。' }
    $header, $body = $read.Result -split "`r`n`r`n", 2
    if ($header -notmatch '^HTTP/1[.][01] 200 ' -or -not $body) { throw '无法读取快船服务状态。' }
    return ($body | ConvertFrom-Json)
  } finally { $pipe.Dispose() }
}

function Get-NearDropTarget {
  if ($StoreDirectory) {
    $directories = @($StoreDirectory)
  } elseif ($env:DATA_DIR) {
    $directories = @(Join-Path $env:DATA_DIR 'neardrop-v1')
  } else {
    $directories = @(
      Join-Path $env:LOCALAPPDATA 'NearDrop/neardrop-v1'
      Join-Path $env:LOCALAPPDATA 'Packages/OpenAI.Codex_2p2nqsd0c76g0/LocalCache/Local/NearDrop/neardrop-v1'
    )
  }
  foreach ($directory in $directories) {
    $service = Read-NearDropStatus $directory
    if ($service -and (-not $ExpectedPid -or $service.pid -eq $ExpectedPid)) { break }
    $service = $null
  }
  if ($ExpectedPid -and -not $service) { throw '原快船进程已退出或改变，请重新打开快船。' }
  if (-not $service.url) { throw '请先启动快船并保持运行，再修复连接。自定义 DATA_DIR 时请使用同一数据目录。' }
  $url = [uri]$service.url
  $process = Get-Process -Id ([int]$service.pid) -ErrorAction Stop
  if ($process.ProcessName -ne 'node' -or -not $process.Path -or $url.Scheme -ne 'http' -or $url.Port -lt 1) {
    throw '无法确认快船服务的进程或端口。'
  }
  $listeners = @(Get-NetTCPConnection -State Listen -OwningProcess $process.Id -LocalPort $url.Port)
  if ($listeners.Count -ne 1) { throw '无法确认快船的监听地址。' }
  $bind = [ipaddress]$listeners[0].LocalAddress
  if ([ipaddress]::IsLoopback($bind)) { throw '当前服务仅本机可访问，请取消 HOST 回环地址设置并重启快船。' }
  if ($bind.ToString() -in @('0.0.0.0', '::')) { $bind = [ipaddress]::Loopback }
  if ($bind.AddressFamily -ne 'InterNetwork') { throw '当前规则需要 IPv4 监听地址，请检查 HOST。' }

  # Only query the verified local listener. Do not follow redirects or use a proxy.
  $probe = [Net.HttpWebRequest]::Create('http://' + $bind + ':' + $url.Port + '/api/info')
  $probe.Proxy = $null
  $probe.AllowAutoRedirect = $false
  $probe.Timeout = $probe.ReadWriteTimeout = 3000
  $response = $probe.GetResponse()
  try { $info = [IO.StreamReader]::new($response.GetResponseStream()).ReadToEnd() | ConvertFrom-Json }
  finally { $response.Dispose() }
  if ($info.service -ne 'neardrop' -or $info.port -ne $url.Port -or $process.HasExited) {
    throw '快船服务状态已改变，请重新检查。'
  }
  return [pscustomobject]@{ Program = $process.Path; Port = $url.Port; Id = $process.Id; Store = (Get-Item -LiteralPath $directory).FullName }
}

function Get-NearDropRule([string]$Store) {
  $rules = @(Get-NetFirewallRule -Name $state.ruleName -PolicyStore $Store -ErrorAction SilentlyContinue -ErrorVariable lookupErrors)
  foreach ($failure in $lookupErrors) {
    if ($failure.CategoryInfo.Category -ne 'ObjectNotFound') { throw $failure }
  }
  if ($rules.Count -gt 1 -or ($rules.Count -eq 1 -and $rules[0].Group -ne 'NearDrop')) {
    throw '同名防火墙规则已被其他应用使用，请检查规则名称。'
  }
  if ($rules.Count) { return $rules[0] }
}

function Test-NearDropRule($Rule, [switch]$IgnoreProgram) {
  # NetSecurity returns flags. Private + Public is 6, Wired + Wireless is 3.
  if (-not $rule -or $rule.Enabled -ne 'True' -or $rule.Direction -ne 'Inbound' -or
      $rule.Action -ne 'Allow' -or [int]$rule.Profile -ne 6 -or $rule.EdgeTraversalPolicy -ne 'Block') { return $false }
  $app = $rule | Get-NetFirewallApplicationFilter
  $ports = $rule | Get-NetFirewallPortFilter
  $address = $rule | Get-NetFirewallAddressFilter
  $types = $rule | Get-NetFirewallInterfaceTypeFilter
  return (($IgnoreProgram -or $app.Program -eq $state.program) -and [string]$ports.Protocol -in @('TCP', '6') -and
    [string]$ports.LocalPort -eq [string]$state.port -and [string]$ports.RemotePort -eq 'Any' -and
    [string]$address.RemoteAddress -eq 'LocalSubnet4' -and [string]$address.LocalAddress -eq 'Any' -and
    [int]$types.InterfaceType -eq 3)
}

try {
  if ($Port -and ($Port -notmatch '^[0-9]+$' -or [long]$Port -lt 1 -or [long]$Port -gt 65535)) { throw 'PORT 必须是 1 到 65535 之间的整数。' }
  $target = Get-NearDropTarget
  $state.port = $target.Port
  $state.ruleName = 'NearDrop-LAN-TCP-' + $state.port
  $state.program = $target.Program
  if (($ExpectedNode -and $ExpectedNode -ne $target.Program) -or ($ExpectedPid -and $ExpectedPid -ne $target.Id) -or
      ($Port -and [int]$Port -ne $target.Port)) { throw '快船进程、路径或端口已改变，请重新检查。' }
  try { $state.configured = Test-NearDropRule (Get-NearDropRule 'ActiveStore') }
  catch {
    # A standard user may be unable to read ActiveStore. Only an explicit repair can elevate.
    if (-not $apply -or $elevated -or $_.CategoryInfo.Category -ne 'PermissionDenied') { throw }
  }
  if (-not $apply) {
    $state | ConvertTo-Json -Compress
    if (-not $state.configured) { exit 2 }
    exit 0
  }

  if (-not $state.configured -and -not $elevated) {
    # Preserve the same instance even when UAC changes the environment or working directory.
    $powerShellPath = Join-Path ([Environment]::GetFolderPath('System')) 'WindowsPowerShell\v1.0\powershell.exe'
    $arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $PSCommandPath +
      '" -Repair -Port ' + $state.port + ' -ExpectedPid ' + $target.Id + ' -ExpectedNode "' + $state.program +
      '" -StoreDirectory "' + $target.Store + '"'
    $child = Start-Process -FilePath $powerShellPath -ArgumentList $arguments -Verb RunAs -WindowStyle Hidden -Wait -PassThru
    if ($child.ExitCode -ne 0) { throw '修复未完成，请检查快船是否仍在运行、数据目录和防火墙策略。' }
    # The elevated child has already checked the effective rule before returning success.
    $state.configured = $true
  }
  if (-not $state.configured -and $elevated) {
    $current = Get-NearDropTarget
    if ($current.Id -ne $target.Id -or $current.Program -ne $target.Program -or $current.Port -ne $target.Port) {
      throw '快船服务状态已改变，请重新检查。'
    }
    $scope = @{
      PolicyStore = 'PersistentStore'; Name = $state.ruleName; Enabled = 'True'; Direction = 'Inbound'; Action = 'Allow'
      Program = $state.program; Protocol = 'TCP'; LocalPort = $state.port; RemotePort = 'Any'
      LocalAddress = 'Any'; RemoteAddress = 'LocalSubnet4'; InterfaceType = 'Wired,Wireless'
      Profile = 'Private,Public'; EdgeTraversalPolicy = 'Block'
    }
    $existing = Get-NearDropRule 'PersistentStore'
    if ($existing) {
      if (-not (Test-NearDropRule $existing -IgnoreProgram)) {
        throw '已有快船规则的范围或状态与默认设置不同，已保留原配置。请检查 Windows 防火墙规则。'
      }
      Set-NetFirewallRule -PolicyStore 'PersistentStore' -Name $state.ruleName -Program $state.program | Out-Null
    } else {
      New-NetFirewallRule @scope -DisplayName ('邻传 NearDrop 局域网 TCP ' + $state.port) -Group 'NearDrop' | Out-Null
    }
    $state.configured = Test-NearDropRule (Get-NearDropRule 'ActiveStore')
  }
  if (-not $state.configured) { throw '规则未生效，请检查 Windows 防火墙策略。' }
  Write-Host ('邻传防火墙规则已就绪。允许同一 IPv4 子网通过 Wi-Fi 或以太网连接 TCP 端口 ' + $state.port + '。')
  Write-Host $state.program
  exit 0
} catch {
  if ($apply) { Write-Error -Message $_.Exception.Message -ErrorAction Continue }
  else {
    $state.error = $_.Exception.Message
    $state | ConvertTo-Json -Compress
  }
  exit 1
}

param(
  [switch]$CheckOnly,
  [switch]$Repair,
  [string]$Port = $env:PORT,
  [string]$ExpectedNode = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$apply = $Repair -and -not $CheckOnly
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$elevated = [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$state = [ordered]@{ configured = $false; elevated = $elevated; program = ''; port = 0; ruleName = '' }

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

function Test-NearDropRule {
  $rule = Get-NearDropRule 'ActiveStore'
  # NetSecurity returns flags. Private + Public is 6, Wired + Wireless is 3.
  if (-not $rule -or $rule.Enabled -ne 'True' -or $rule.Direction -ne 'Inbound' -or
      $rule.Action -ne 'Allow' -or [int]$rule.Profile -ne 6 -or $rule.EdgeTraversalPolicy -ne 'Block') { return $false }
  $app = $rule | Get-NetFirewallApplicationFilter
  $ports = $rule | Get-NetFirewallPortFilter
  $address = $rule | Get-NetFirewallAddressFilter
  $types = $rule | Get-NetFirewallInterfaceTypeFilter
  return ($app.Program -eq $state.program -and [string]$ports.Protocol -in @('TCP', '6') -and
    [string]$ports.LocalPort -eq [string]$state.port -and [string]$ports.RemotePort -eq 'Any' -and
    [string]$address.RemoteAddress -eq 'LocalSubnet4' -and [string]$address.LocalAddress -eq 'Any' -and
    [int]$types.InterfaceType -eq 3)
}

try {
  if (-not $Port) { $Port = '3210' }
  if ($Port -notmatch '^[0-9]+$' -or [long]$Port -lt 1 -or [long]$Port -gt 65535) { throw 'PORT 必须是 1 到 65535 之间的整数。' }
  $state.port = [int]$Port
  $state.ruleName = 'NearDrop-LAN-TCP-' + $state.port
  $state.program = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
  if ($ExpectedNode -and $ExpectedNode -ne $state.program) { throw '管理员账户使用不同的 Node.js 路径，请在同一账户下运行修复。' }
  try { $state.configured = Test-NearDropRule }
  catch {
    # A standard user may be unable to read ActiveStore. Only an explicit repair can elevate.
    if (-not $apply -or $elevated -or $_.CategoryInfo.Category -ne 'PermissionDenied') { throw }
  }
  if (-not $apply) { $state | ConvertTo-Json -Compress; exit 0 }

  if (-not $state.configured -and -not $elevated) {
    # Preserve both the original port and the Node.js installation across UAC.
    $powerShellPath = Join-Path ([Environment]::GetFolderPath('System')) 'WindowsPowerShell\v1.0\powershell.exe'
    $arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $PSCommandPath +
      '" -Repair -Port ' + $state.port + ' -ExpectedNode "' + $state.program + '"'
    $child = Start-Process -FilePath $powerShellPath -ArgumentList $arguments -Verb RunAs -WindowStyle Hidden -Wait -PassThru
    if ($child.ExitCode -ne 0) { throw '修复未完成，请检查管理员账户中的 Node.js 路径和防火墙策略。' }
    # The elevated child has already checked the effective rule before returning success.
    $state.configured = $true
  }
  if (-not $state.configured -and $elevated) {
    $scope = @{
      PolicyStore = 'PersistentStore'; Name = $state.ruleName; Enabled = 'True'; Direction = 'Inbound'; Action = 'Allow'
      Program = $state.program; Protocol = 'TCP'; LocalPort = $state.port; RemotePort = 'Any'
      LocalAddress = 'Any'; RemoteAddress = 'LocalSubnet4'; InterfaceType = 'Wired,Wireless'
      Profile = 'Private,Public'; EdgeTraversalPolicy = 'Block'
    }
    if (Get-NearDropRule 'PersistentStore') {
      Set-NetFirewallRule @scope | Out-Null
    } else {
      New-NetFirewallRule @scope -DisplayName ('邻传 NearDrop 局域网 TCP ' + $state.port) -Group 'NearDrop' | Out-Null
    }
    $state.configured = Test-NearDropRule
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

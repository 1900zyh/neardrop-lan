param(
  [string]$OutputPath = '',
  [string]$NodePath = '',
  [string]$NodeLicensePath = ''
)

$ErrorActionPreference = 'Stop'
function Get-NearDropFileHash([string]$Path) {
  $stream = [System.IO.File]::OpenRead($Path)
  $algorithm = [System.Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
  finally { $algorithm.Dispose(); $stream.Dispose() }
}
function Assert-NearDropBuildPath([string]$Path, [string]$Root) {
  $fullPath = [System.IO.Path]::GetFullPath($Path)
  $fullRoot = [System.IO.Path]::GetFullPath($Root)
  if (-not [string]::Equals($fullPath, $fullRoot, [System.StringComparison]::OrdinalIgnoreCase) -and
      -not $fullPath.StartsWith($fullRoot + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw 'The build path must remain inside the project build root.'
  }
  for ($current = $fullPath; $current; $current = [System.IO.Path]::GetDirectoryName($current)) {
    $item = Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue
    if ($null -ne $item -and (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
      throw "The build path $current contains a symbolic link or junction."
    }
  }
}
$projectDirectory = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
if (-not $OutputPath) { $OutputPath = Join-Path (Split-Path $projectDirectory -Parent) 'NearDrop.exe' }
$OutputPath = [System.IO.Path]::GetFullPath($OutputPath)
if ([System.IO.Path]::GetExtension($OutputPath) -ne '.exe') { throw 'The output file must have the .exe extension.' }
$outputDirectory = Split-Path $OutputPath -Parent
if (-not (Test-Path -LiteralPath $outputDirectory -PathType Container)) { throw 'The output directory does not exist.' }
if (-not $NodePath) { $NodePath = (Get-Command node.exe -ErrorAction Stop).Source }
$NodePath = [System.IO.Path]::GetFullPath($NodePath)
$node = (& $NodePath -p 'JSON.stringify({ version: process.version, arch: process.arch, platform: process.platform })') | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $node.platform -ne 'win32' -or $node.arch -ne 'x64' -or $node.version -notmatch '^v(\d+)\.\d+\.\d+$' -or [int]$Matches[1] -lt 20) { throw 'An official Windows x64 Node.js 20+ runtime is required.' }
$framework = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319'
$compiler = Join-Path $framework 'csc.exe'
if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) { throw 'The Windows .NET Framework C# compiler was not found.' }
$package = Get-Content -LiteralPath (Join-Path $projectDirectory 'package.json') -Raw | ConvertFrom-Json
$version = [string]$package.version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'A numeric application version is required.' }
$source = Join-Path $PSScriptRoot 'windows-exe-launcher.cs'
$desktopSource = Join-Path $PSScriptRoot 'windows-desktop-window.cs'
if (-not (Test-Path -LiteralPath $desktopSource -PathType Leaf)) { throw 'The Windows desktop source scripts/windows-desktop-window.cs is missing.' }
$icon = Join-Path $PSScriptRoot 'neardrop.ico'
if (-not (Test-Path -LiteralPath $icon -PathType Leaf)) { throw 'The Windows application icon is missing: scripts/neardrop.ico' }
$files = @('server.js','launcher.js','storage.js','package.json','scripts/repair-network.ps1','WebView2-LICENSE.txt','WebView2-SOURCE.txt') + @(Get-ChildItem (Join-Path $projectDirectory 'public') -File | ForEach-Object { 'public/' + $_.Name })
foreach ($relative in $files) {
  if (-not (Test-Path -LiteralPath (Join-Path $projectDirectory $relative) -PathType Leaf)) { throw "Required application file is missing: $relative" }
}

$buildRoot = Join-Path $projectDirectory 'build'
Assert-NearDropBuildPath $buildRoot $buildRoot
New-Item -ItemType Directory -Path $buildRoot -Force | Out-Null
$build = Join-Path $buildRoot ('exe-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $build -Force | Out-Null
try {
  $license = Join-Path $projectDirectory 'Node-LICENSE.txt'
  $nodeSource = Join-Path $projectDirectory 'Node-SOURCE.txt'
  if (!(Select-String -Path $nodeSource -SimpleMatch (Get-NearDropFileHash $NodePath))) {throw 'Runtime mismatch'}
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  # These pins cover the official package, including its SDK binaries and license.
  $webView2Version = '1.0.4443.33'
  $webView2PackageHash = 'a570cb0767db31c525040c4f889aa32cedbd71ff92d5fc2e0e98b85f9530d44b'
  $webView2PackageName = 'microsoft.web.webview2.' + $webView2Version + '.nupkg'
  $webView2Url = 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/' + $webView2Version + '/' + $webView2PackageName
  $webView2Package = Join-Path $buildRoot $webView2PackageName
  $webView2Sdk = Join-Path $buildRoot ('webview2-SDK-' + $webView2Version)
  Assert-NearDropBuildPath $webView2Package $buildRoot
  Assert-NearDropBuildPath $webView2Sdk $buildRoot
  if (-not (Test-Path -LiteralPath $webView2Package -PathType Leaf)) {
    if (Test-Path -LiteralPath $webView2Package) { throw 'The WebView2 package cache path must be a file.' }
    $download = Join-Path $build $webView2PackageName
    & curl.exe --disable --fail --show-error --silent --noproxy api.nuget.org --proto '=https' --tlsv1.2 --max-redirs 0 --retry 3 --connect-timeout 30 --max-time 180 --output $download $webView2Url
    if ($LASTEXITCODE -ne 0) { throw 'The official WebView2 NuGet package download failed.' }
    if ((Get-NearDropFileHash $download) -ne $webView2PackageHash) { throw 'The downloaded WebView2 NuGet package failed SHA256 verification.' }
    Move-Item -LiteralPath $download -Destination $webView2Package
  }
  if ((Get-NearDropFileHash $webView2Package) -ne $webView2PackageHash) { throw 'The cached WebView2 NuGet package failed SHA256 verification.' }
  $webView2Files = @(
    [pscustomobject]@{ PackagePath='lib/net462/Microsoft.Web.WebView2.Core.dll'; Path='webview/Microsoft.Web.WebView2.Core.dll' }
    [pscustomobject]@{ PackagePath='lib/net462/Microsoft.Web.WebView2.WinForms.dll'; Path='webview/Microsoft.Web.WebView2.WinForms.dll' }
    [pscustomobject]@{ PackagePath='runtimes/win-x64/native/WebView2Loader.dll'; Path='WebView2Loader.dll' }
  )
  $webView2Entries = @()
  $sdkArchive = [System.IO.Compression.ZipFile]::OpenRead($webView2Package)
  try {
    $licenseEntry = $sdkArchive.GetEntry('LICENSE.txt')
    if ($null -eq $licenseEntry) { throw 'The WebView2 NuGet package license is missing.' }
    $licenseReader = New-Object System.IO.StreamReader($licenseEntry.Open())
    try { $packageLicense = $licenseReader.ReadToEnd().Replace("`r`n", "`n") }
    finally { $licenseReader.Dispose() }
    $bundledLicense = [System.IO.File]::ReadAllText((Join-Path $projectDirectory 'WebView2-LICENSE.txt')).Replace("`r`n", "`n")
    if (-not [string]::Equals($bundledLicense, $packageLicense, [System.StringComparison]::Ordinal)) {
      throw 'WebView2-LICENSE.txt must match LICENSE.txt from the pinned NuGet package.'
    }
    # Extract only the allowlisted redistributables, replacing any stale SDK cache.
    foreach ($file in $webView2Files) {
      $entry = $sdkArchive.GetEntry($file.PackagePath)
      if ($null -eq $entry) { throw "The WebView2 SDK file $($file.PackagePath) is missing." }
      $destination = Join-Path $webView2Sdk $file.Path
      Assert-NearDropBuildPath $destination $buildRoot
      New-Item -ItemType Directory -Path (Split-Path $destination -Parent) -Force | Out-Null
      $inputStream = $entry.Open()
      try {
        $outputStream = [System.IO.File]::Open($destination, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        try { $inputStream.CopyTo($outputStream) } finally { $outputStream.Dispose() }
      } finally { $inputStream.Dispose() }
      $webView2Entries += [pscustomobject]@{ Path=$file.Path; Source=$destination }
    }
  } finally { $sdkArchive.Dispose() }
  $webView2Core = Join-Path $webView2Sdk 'webview/Microsoft.Web.WebView2.Core.dll'
  $webView2WinForms = Join-Path $webView2Sdk 'webview/Microsoft.Web.WebView2.WinForms.dll'
  $entries = @()
  foreach ($relative in ($files | Sort-Object -Unique)) { $entries += [pscustomobject]@{ Path=$relative.Replace('\', '/'); Source=(Join-Path $projectDirectory $relative) } }
  $entries += $webView2Entries
  $entries += [pscustomobject]@{ Path='runtime/node.exe'; Source=$NodePath }
  $entries += [pscustomobject]@{ Path='runtime/Node-LICENSE.txt'; Source=$license }
  $entries += [pscustomobject]@{ Path='runtime/Node-SOURCE.txt'; Source=$nodeSource }
  $manifest = ''
  foreach ($entry in $entries) { $manifest += (Get-NearDropFileHash $entry.Source) + "`t" + (Get-Item -LiteralPath $entry.Source).Length + "`t" + $entry.Path + "`n" }
  $manifestPath = Join-Path $build 'bundle-manifest.txt'
  [System.IO.File]::WriteAllText($manifestPath, $manifest, $utf8)
  $entries += [pscustomobject]@{ Path='bundle-manifest.txt'; Source=$manifestPath }
  $payload = Join-Path $build 'payload.zip'
  $archive = [System.IO.Compression.ZipFile]::Open($payload, [System.IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($entry in $entries) {
      $zipEntry = $archive.CreateEntry($entry.Path, [System.IO.Compression.CompressionLevel]::Optimal)
      # Stable timestamps keep identical inputs in a stable runtime directory on rebuild.
      $zipEntry.LastWriteTime = [DateTimeOffset]::new(2020, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
      $inputStream = [System.IO.File]::OpenRead($entry.Source)
      try {
        $outputStream = $zipEntry.Open()
        try { $inputStream.CopyTo($outputStream) } finally { $outputStream.Dispose() }
      } finally { $inputStream.Dispose() }
    }
  } finally { $archive.Dispose() }
  $payloadHash = Get-NearDropFileHash $payload
  $generatedSource = Join-Path $build 'NearDrop.cs'
  $code = [System.IO.File]::ReadAllText($source).Replace('@@PAYLOAD_SHA256@@', $payloadHash).Replace('@@APP_VERSION@@', $version).Replace('@@ASSEMBLY_VERSION@@', ($version + '.0')).Replace('@@NODE_VERSION@@', [string]$node.version)
  [System.IO.File]::WriteAllText($generatedSource, $code, $utf8)
  $temporaryExe = Join-Path $build 'NearDrop.exe'
  $compilerArgs = @(
    '/nologo', '/target:winexe', '/platform:x64', '/optimize+', "/out:$temporaryExe", "/win32icon:$icon",
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.IO.Compression.dll', '/reference:System.IO.Compression.FileSystem.dll',
    "/reference:$webView2Core", "/reference:$webView2WinForms",
    "/resource:$payload,NearDrop.Payload.zip", "/resource:$manifestPath,NearDrop.Manifest.txt", $generatedSource, $desktopSource
  )
  & $compiler @compilerArgs
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $temporaryExe)) { throw 'The Windows executable build failed.' }
  Move-Item -LiteralPath $temporaryExe -Destination $OutputPath -Force
  $exeHash = Get-NearDropFileHash $OutputPath
  [System.IO.File]::WriteAllText(($OutputPath + '.sha256'), ($exeHash + '  ' + [System.IO.Path]::GetFileName($OutputPath) + "`n"), $utf8)
  [pscustomobject]@{ Executable=$OutputPath; SizeMB=[Math]::Round((Get-Item -LiteralPath $OutputPath).Length/1MB, 1); NodeVersion=$node.version; WebView2Version=$webView2Version; Files=$entries.Count; SHA256=$exeHash } | ConvertTo-Json
} finally {
  $resolvedBuild = [System.IO.Path]::GetFullPath($build)
  if (-not $resolvedBuild.StartsWith([System.IO.Path]::GetFullPath($buildRoot) + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) { throw 'Refusing to clean a build directory outside the project build root.' }
  Assert-NearDropBuildPath $resolvedBuild $buildRoot
  if (Test-Path -LiteralPath $resolvedBuild -PathType Container) { Remove-Item -LiteralPath $resolvedBuild -Recurse -Force }
}



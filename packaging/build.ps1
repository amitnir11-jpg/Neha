[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$source = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$build = Join-Path $source '.perfect-daksh-build'
$payload = Join-Path $build 'application'
$archive = Join-Path $build 'application.zip'
$installer = Join-Path $build 'Perfect Daksh Setup.exe'
$releaseFolder = Join-Path $source 'release'
$compiler = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe'
$postgres = 'C:\Program Files\PostgreSQL\18'

if (Test-Path $build) {
  $resolvedBuild = (Resolve-Path -LiteralPath $build).Path
  if ($resolvedBuild -ne (Join-Path $source '.perfect-daksh-build')) {
    throw "Refusing to replace a build folder outside the intended workspace: $resolvedBuild"
  }
  if (-not (Test-Path (Join-Path $build '.perfect-daksh-build-marker'))) {
    throw "Refusing to replace an unrecognized build folder: $build"
  }
  try {
    Remove-Item -LiteralPath $build -Recurse -Force
  } catch {
    # A virus scanner can briefly retain a copied runtime file. Preserve the
    # failed build for inspection and continue into a fresh, marked folder.
    $build = Join-Path $source ('.perfect-daksh-build-' + [guid]::NewGuid().ToString('N'))
    $payload = Join-Path $build 'application'
    $archive = Join-Path $build 'application.zip'
    $installer = Join-Path $build 'Perfect Daksh Setup.exe'
    Write-Warning "The prior temporary build folder is locked; using $build"
  }
}
New-Item -ItemType Directory -Path $payload -Force | Out-Null
New-Item -ItemType File -Path (Join-Path $build '.perfect-daksh-build-marker') | Out-Null
New-Item -ItemType Directory -Path (Join-Path $payload 'runtime') | Out-Null
New-Item -ItemType Directory -Path (Join-Path $payload 'scripts') | Out-Null
New-Item -ItemType Directory -Path (Join-Path $payload 'postgres') | Out-Null
New-Item -ItemType Directory -Path (Join-Path $payload 'prerequisites') | Out-Null

foreach ($file in @('server.js', 'package.json', 'version.json')) {
  # Copy to an explicit filename. This prevents PowerShell from treating the
  # destination directory ambiguously and guarantees root launch files are
  # present in the embedded installer payload.
  Copy-Item -LiteralPath (Join-Path $source $file) -Destination (Join-Path $payload $file)
}
foreach ($folder in @('assets', 'config', 'models', 'prisma', 'public', 'routes', 'services', 'utils')) {
  Copy-Item -LiteralPath (Join-Path $source $folder) -Destination $payload -Recurse
}
& node (Join-Path $source 'scripts\export-installed-catalogue.js') (Join-Path $payload 'assets\default-catalogue.json.gz')
if ($LASTEXITCODE -ne 0) { throw 'Could not bundle the original master catalogue.' }
foreach ($file in @('local-https-proxy.js', 'ensure-local-https-certificate.ps1')) {
  Copy-Item -LiteralPath (Join-Path $source "scripts\$file") -Destination (Join-Path $payload 'scripts')
}
foreach ($file in @('installed-start.js', 'installed-update.js', 'desktop-window.js')) {
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination (Join-Path $payload 'scripts')
}
Copy-Item -LiteralPath 'C:\Program Files\nodejs\node.exe' -Destination (Join-Path $payload 'runtime')
Copy-Item -LiteralPath (Join-Path $postgres 'server_license.txt') -Destination (Join-Path $payload 'postgres\LICENSE.txt')
Copy-Item -LiteralPath (Join-Path $postgres 'installer\vcredist_x64.exe') -Destination (Join-Path $payload 'prerequisites')

& robocopy.exe (Join-Path $source 'node_modules') (Join-Path $payload 'node_modules') /E /XF '*.tmp*' /XD '.cache' /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -gt 7) { throw "Could not copy Node dependencies: robocopy exit $LASTEXITCODE" }
foreach ($folder in @('bin', 'lib', 'share')) {
  Copy-Item -LiteralPath (Join-Path $postgres $folder) -Destination (Join-Path $payload 'postgres') -Recurse
}

$version = (Get-Content -LiteralPath (Join-Path $source 'version.json') -Raw | ConvertFrom-Json).version
$assemblyInfo = Join-Path $build 'AssemblyInfo.cs'
@('[assembly: System.Reflection.AssemblyTitle("Daksh Inventory Solution")]', ('[assembly: System.Reflection.AssemblyVersion("{0}.0")]' -f $version), ('[assembly: System.Reflection.AssemblyFileVersion("{0}.0")]' -f $version)) | Set-Content -LiteralPath $assemblyInfo
$icon = Join-Path $source 'public\brand\favicon.ico'
& $compiler /nologo /target:winexe /platform:anycpu /r:System.Windows.Forms.dll "/win32icon:$icon" "/out:$(Join-Path $payload 'PerfectDaksh.exe')" (Join-Path $PSScriptRoot 'PerfectDaksh.cs') $assemblyInfo
if ($LASTEXITCODE -ne 0) { throw 'Could not compile the application launcher.' }
& $compiler /nologo /target:winexe /platform:anycpu /r:System.Windows.Forms.dll "/win32icon:$icon" "/out:$(Join-Path $payload 'Uninstall.exe')" (Join-Path $PSScriptRoot 'Uninstall.cs') $assemblyInfo
if ($LASTEXITCODE -ne 0) { throw 'Could not compile the uninstaller.' }

Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($payload, $archive, [System.IO.Compression.CompressionLevel]::Optimal, $false)
& $compiler /nologo /target:winexe /platform:anycpu /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.IO.Compression.dll "/win32icon:$icon" "/resource:$archive,Payload" "/out:$installer" (Join-Path $PSScriptRoot 'Setup.cs') $assemblyInfo
if ($LASTEXITCODE -ne 0) { throw 'Could not compile the installer.' }

# Publish exactly one versioned installer. A setup file contains the complete
# application, so retaining prior setup EXEs wastes disk space without making
# installed customer data any safer.
New-Item -ItemType Directory -Path $releaseFolder -Force | Out-Null
Get-ChildItem -LiteralPath $releaseFolder -File -Filter 'Perfect-Daksh-Setup-*.exe' -ErrorAction SilentlyContinue |
  ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force }
$publishedInstaller = Join-Path $releaseFolder ("Perfect-Daksh-Setup-{0}.exe" -f $version)
Copy-Item -LiteralPath $installer -Destination $publishedInstaller -Force
# Get-FileHash is unavailable in some supported Windows PowerShell hosts.
# Use .NET directly so every release completes and reports its checksum.
$installerStream = [System.IO.File]::OpenRead($publishedInstaller)
$installerHasher = [System.Security.Cryptography.SHA256]::Create()
try {
  $installerHash = ([System.BitConverter]::ToString($installerHasher.ComputeHash($installerStream))).Replace('-', '')
} finally {
  $installerHasher.Dispose()
  $installerStream.Dispose()
}
$fileCount = (Get-ChildItem $payload -Recurse -File | Measure-Object).Count

# The published setup EXE is the only delivery artifact. Remove the temporary
# unpacked payload and duplicate setup EXE after a successful publish so a
# completed build does not leave another full application copy in the workspace.
$resolvedCompletedBuild = (Resolve-Path -LiteralPath $build).Path
if (-not (Test-Path (Join-Path $resolvedCompletedBuild '.perfect-daksh-build-marker'))) {
  throw "Refusing to remove an unrecognized temporary build folder: $resolvedCompletedBuild"
}
Remove-Item -LiteralPath $resolvedCompletedBuild -Recurse -Force

[pscustomobject]@{
  Installer = $publishedInstaller
  InstallerBytes = (Get-Item $publishedInstaller).Length
  InstallerSha256 = $installerHash
  Files = $fileCount
  TemporaryBuildRemoved = $true
} | Format-List

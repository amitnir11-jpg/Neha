[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$workspace = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$targets = @(
  'mobile_scanner_app\build',
  'mobile_scanner_app\.dart_tool',
  'mobile_scanner_app\android\.gradle',
  'outputs\Perfect Daksh Setup Fixed.exe'
)

$removedBytes = [int64]0
foreach ($relativeTarget in $targets) {
  $expected = Join-Path $workspace $relativeTarget
  if (-not (Test-Path -LiteralPath $expected)) { continue }
  $resolved = (Resolve-Path -LiteralPath $expected).Path
  if (-not $resolved.StartsWith($workspace + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to remove a target outside the workspace: $resolved"
  }
  $item = Get-Item -LiteralPath $resolved -Force
  $bytes = if ($item.PSIsContainer) {
    (Get-ChildItem -LiteralPath $resolved -Recurse -Force -File | Measure-Object -Property Length -Sum).Sum
  } else {
    $item.Length
  }
  if ($null -ne $bytes) { $removedBytes += [int64]$bytes }
  Remove-Item -LiteralPath $resolved -Recurse -Force
}

[pscustomobject]@{
  RemovedBytes = $removedBytes
  RemovedMB = [math]::Round($removedBytes / 1MB, 1)
  CurrentInstaller = Get-ChildItem -LiteralPath (Join-Path $workspace 'release') -File -Filter 'Perfect-Daksh-Setup-*.exe' |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 1 -ExpandProperty FullName
} | Format-List

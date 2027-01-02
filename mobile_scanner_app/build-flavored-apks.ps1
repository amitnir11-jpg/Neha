[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path $PSScriptRoot).Path
$workspaceRoot = (Resolve-Path (Join-Path $projectRoot '..')).Path
$workspaceFlutterRoot = Join-Path $workspaceRoot '.flutter-sdk'
$flutterRoot = if (Test-Path (Join-Path $workspaceFlutterRoot 'bin\cache\dart-sdk\bin\dart.exe')) {
  $workspaceFlutterRoot
} else {
  'C:\flutter\flutter'
}
$dart = Join-Path $flutterRoot 'bin\cache\dart-sdk\bin\dart.exe'
$flutterTools = Join-Path $flutterRoot 'bin\cache\flutter_tools.snapshot'
$androidSdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
$apksigner = Join-Path $androidSdk 'build-tools\37.0.0\apksigner.bat'
$aapt = Join-Path $androidSdk 'build-tools\37.0.0\aapt.exe'
$javaCandidates = @(
  (Join-Path $env:ProgramFiles 'Android\Android Studio\jbr'),
  (Join-Path $env:ProgramFiles 'Android\Android Studio1\jbr'),
  (Join-Path $env:ProgramFiles 'Microsoft\jdk-21')
)
$javaRoot = $javaCandidates | Where-Object { Test-Path (Join-Path $_ 'bin\java.exe') } | Select-Object -First 1
if (-not (Test-Path $dart) -or -not (Test-Path $flutterTools)) { throw "Flutter SDK was not found at $flutterRoot." }
if (-not $javaRoot) { throw 'A JDK was not found. Install Android Studio or a supported JDK before building APKs.' }
if (-not (Test-Path $apksigner) -or -not (Test-Path $aapt)) { throw "Android SDK build tools were not found under $androidSdk." }

$env:FLUTTER_ROOT = $flutterRoot
$env:JAVA_HOME = $javaRoot
$env:ANDROID_HOME = $androidSdk
$env:ANDROID_SDK_ROOT = $androidSdk
$env:DAKSH_ANDROID_DEBUG_KEYSTORE = Join-Path $env:USERPROFILE '.android\debug.keystore'
$env:Path = "$javaRoot\bin;$flutterRoot\bin;$env:Path"

$pubspec = Get-Content -LiteralPath (Join-Path $projectRoot 'pubspec.yaml') -Raw
$versionMatch = [regex]::Match($pubspec, '(?m)^version:\s*(\d+\.\d+\.\d+)\+(\d+)\s*$')
if (-not $versionMatch.Success) { throw 'pubspec.yaml must contain a version in name+build format.' }
$versionName = $versionMatch.Groups[1].Value
$versionCode = [int]$versionMatch.Groups[2].Value
$minimumUpgradeCode = 2060
if ($versionCode -le $minimumUpgradeCode) {
  throw "APK versionCode $versionCode must be greater than the currently served Production APK versionCode $minimumUpgradeCode."
}

function Invoke-FlutterTool([string[]]$Arguments) {
  & $dart $flutterTools @Arguments
  if ($LASTEXITCODE -ne 0) { throw "Flutter command failed: flutter $($Arguments -join ' ') (exit $LASTEXITCODE)." }
}

function Write-LauncherIcon([string]$Destination, [bool]$Testing) {
  Add-Type -AssemblyName System.Drawing
  $sourcePath = Join-Path $workspaceRoot 'public\brand\app-icon.png'
  $outputDirectory = Split-Path -Parent $Destination
  New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null
  $source = [System.Drawing.Image]::FromFile($sourcePath)
  $canvas = New-Object System.Drawing.Bitmap(1024, 1024, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $graphics = [System.Drawing.Graphics]::FromImage($canvas)
  try {
    $graphics.Clear([System.Drawing.Color]::Transparent)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $graphics.DrawImage($source, 0, 0, 1024, 1024)
    if ($Testing) {
      $tint = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(38, 234, 118, 0))
      $banner = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(242, 213, 95, 0))
      $textBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
      $font = New-Object System.Drawing.Font('Arial', 112, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
      $format = New-Object System.Drawing.StringFormat
      try {
        $format.Alignment = [System.Drawing.StringAlignment]::Center
        $format.LineAlignment = [System.Drawing.StringAlignment]::Center
        $graphics.FillRectangle($tint, 0, 0, 1024, 1024)
        $graphics.FillRectangle($banner, 0, 820, 1024, 204)
        $graphics.DrawString('TEST', $font, $textBrush, (New-Object System.Drawing.RectangleF(0, 826, 1024, 192)), $format)
      } finally {
        $format.Dispose(); $font.Dispose(); $textBrush.Dispose(); $banner.Dispose(); $tint.Dispose()
      }
    }
    $canvas.Save($Destination, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally {
    $graphics.Dispose(); $canvas.Dispose(); $source.Dispose()
  }
}

$densitySizes = @{
  'mipmap-mdpi' = 48
  'mipmap-hdpi' = 72
  'mipmap-xhdpi' = 96
  'mipmap-xxhdpi' = 144
  'mipmap-xxxhdpi' = 192
}
foreach ($entry in $densitySizes.GetEnumerator()) {
  $productionIcon = Join-Path $projectRoot "android\app\src\main\res\$($entry.Key)\ic_launcher.png"
  $testingIcon = Join-Path $projectRoot "android\app\src\staging\res\$($entry.Key)\ic_launcher.png"
  foreach ($target in @(@{ Path = $productionIcon; Testing = $false }, @{ Path = $testingIcon; Testing = $true })) {
    $temp = "$($target.Path).tmp.png"
    Write-LauncherIcon $temp ([bool]$target.Testing)
    $image = [System.Drawing.Image]::FromFile($temp)
    $resized = New-Object System.Drawing.Bitmap([int]$entry.Value, [int]$entry.Value)
    $draw = [System.Drawing.Graphics]::FromImage($resized)
    try {
      $draw.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $draw.DrawImage($image, 0, 0, [int]$entry.Value, [int]$entry.Value)
      $resized.Save($target.Path, [System.Drawing.Imaging.ImageFormat]::Png)
    } finally { $draw.Dispose(); $resized.Dispose(); $image.Dispose(); Remove-Item -LiteralPath $temp -Force }
  }
}

Push-Location $projectRoot
Invoke-FlutterTool @('pub', 'get', '--offline')
$builds = @(
  @{ Flavor = 'production'; Environment = 'production'; App = 'Daksh Inventory'; Package = 'com.daksh.inventory.scanner'; Url = 'https://dakshinventory.up.railway.app'; File = 'Daksh_Inventory_Production.apk' },
  @{ Flavor = 'staging'; Environment = 'testing'; App = 'Daksh Testing'; Package = 'com.daksh.inventory.scanner.testing'; Url = 'https://neha-testing-testing.up.railway.app'; File = 'Daksh_Inventory_Testing.apk' }
)
$expectedCertificate = '14f0191a2dde8cbe83e44c36051632fa67307cb717d0d45290602bf842071f97'
$buildDate = [DateTime]::UtcNow.ToString('o')

foreach ($build in $builds) {
  Invoke-FlutterTool @(
    'build', 'apk', '--release', '--flavor', $build.Flavor,
    '--target-platform', 'android-arm64',
    '--build-name', $versionName,
    '--build-number', "$versionCode",
    "--dart-define=DAKSH_ENVIRONMENT=$($build.Environment)",
    "--dart-define=DAKSH_CLOUD_URL=$($build.Url)"
  )

  $builtApk = Join-Path $projectRoot "build\app\outputs\flutter-apk\app-$($build.Flavor)-release.apk"
  if (-not (Test-Path $builtApk)) { throw "Flutter did not produce the expected APK: $builtApk" }
  $badging = (& $aapt dump badging $builtApk | Select-Object -First 1)
  if ($badging -notmatch "package: name='$([regex]::Escape($build.Package))' versionCode='$versionCode' versionName='$([regex]::Escape($versionName))'") {
    throw "Built APK metadata does not match $($build.Flavor): $badging"
  }
  $signatureOutput = (& $apksigner verify --print-certs $builtApk 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0) { throw "APK signature verification failed for $($build.Flavor): $signatureOutput" }
  $signatureMatch = [regex]::Match($signatureOutput, 'certificate SHA-256 digest:\s*([a-fA-F0-9]{64})')
  if (-not $signatureMatch.Success -or $signatureMatch.Groups[1].Value.ToLowerInvariant() -ne $expectedCertificate) {
    throw "The $($build.Flavor) APK signing certificate does not match the currently served Production APK."
  }

  $destination = Join-Path $workspaceRoot "public\downloads\apk\$($build.Environment)"
  New-Item -ItemType Directory -Path $destination -Force | Out-Null
  $publishedApk = Join-Path $destination $build.File
  Copy-Item -LiteralPath $builtApk -Destination $publishedApk -Force
  $manifest = [ordered]@{
    environment = $build.Environment
    applicationName = $build.App
    packageId = $build.Package
    version = $versionName
    buildNumber = $versionCode
    buildDate = $buildDate
    abi = 'arm64-v8a'
    fileName = $build.File
  }
  $manifestPath = Join-Path $destination 'manifest.json'
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
[System.IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json), $utf8NoBom)
  [pscustomobject]@{
    Environment = $build.Flavor
    Application = $build.App
    PackageId = $build.Package
    Version = $versionName
    BuildNumber = $versionCode
    Bytes = (Get-Item $publishedApk).Length
    SigningCertificateSha256 = $signatureMatch.Groups[1].Value.ToLowerInvariant()
    Path = $publishedApk
  } | Format-List
}
Pop-Location


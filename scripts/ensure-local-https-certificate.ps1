[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$DataRoot,
  [Parameter(Mandatory = $true)][string[]]$IpAddresses
)

$ErrorActionPreference = 'Stop'
Import-Module Microsoft.PowerShell.Security -ErrorAction Stop
if (-not (Get-PSDrive -Name Cert -ErrorAction SilentlyContinue)) {
  New-PSDrive -Name Cert -PSProvider Certificate -Root '\' | Out-Null
}
New-Item -ItemType Directory -Force -Path $DataRoot | Out-Null
$metadataPath = Join-Path $DataRoot 'certificate.json'
$rootPath = Join-Path $DataRoot 'daksh-local-root-ca.cer'
$pfxPath = Join-Path $DataRoot 'daksh-local-server.pfx'
$passwordPath = Join-Path $DataRoot 'daksh-local-server-password.txt'

$metadata = if (Test-Path $metadataPath) { Get-Content -Raw $metadataPath | ConvertFrom-Json } else { $null }
$root = if ($metadata -and $metadata.rootThumbprint) {
  Get-ChildItem 'Cert:\CurrentUser\My' | Where-Object Thumbprint -eq $metadata.rootThumbprint | Select-Object -First 1
}
if (-not $root) {
  $root = New-SelfSignedCertificate -Type Custom -Subject 'CN=Daksh Inventory Local Root CA' `
    -FriendlyName 'Daksh Inventory Local Root CA' -KeyAlgorithm RSA -KeyLength 4096 -HashAlgorithm SHA256 `
    -KeyExportPolicy Exportable -KeyUsage CertSign,CRLSign,DigitalSignature -NotAfter (Get-Date).AddYears(10) `
    -CertStoreLocation 'Cert:\CurrentUser\My' -TextExtension @('2.5.29.19={text}CA=true&pathlength=0')
  Export-Certificate -Cert $root -FilePath $rootPath -Force | Out-Null
}
if (-not (Test-Path $rootPath)) {
  Export-Certificate -Cert $root -FilePath $rootPath -Force | Out-Null
}
if ($env:DAKSH_TRUST_LOCAL_CA -eq 'true') {
  $trustedRoot = Get-ChildItem 'Cert:\CurrentUser\Root' | Where-Object Thumbprint -eq $root.Thumbprint | Select-Object -First 1
  if (-not $trustedRoot) {
    Import-Certificate -FilePath $rootPath -CertStoreLocation 'Cert:\CurrentUser\Root' | Out-Null
  }
}

if (-not (Test-Path $passwordPath)) {
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  [IO.File]::WriteAllText($passwordPath, [Convert]::ToBase64String($bytes))
}
$passwordText = [IO.File]::ReadAllText($passwordPath).Trim()
$password = ConvertTo-SecureString -String $passwordText -AsPlainText -Force

$ips = @($IpAddresses | ForEach-Object { $_.Trim() } | Where-Object { $_ -match '^\d{1,3}(?:\.\d{1,3}){3}$' } | Select-Object -Unique)
if (-not $ips) { throw 'No LAN IPv4 address was provided for the HTTPS certificate.' }
$san = @('DNS=localhost', 'DNS=daksh.local', 'IPAddress=127.0.0.1') + @($ips | ForEach-Object { "IPAddress=$_" })
$leaf = New-SelfSignedCertificate -Type Custom -Subject 'CN=Daksh Inventory Local Server' -Signer $root `
  -FriendlyName 'Daksh Inventory Local HTTPS' -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 `
  -KeyExportPolicy Exportable -KeyUsage DigitalSignature,KeyEncipherment -NotAfter (Get-Date).AddYears(2) `
  -CertStoreLocation 'Cert:\CurrentUser\My' -TextExtension @(
    '2.5.29.19={text}CA=false',
    '2.5.29.37={text}1.3.6.1.5.5.7.3.1',
    "2.5.29.17={text}$($san -join '&')"
  )
# Do not send the self-signed root in the TLS handshake. Android/Chrome trusts
# the root only after the operator installs the exported .cer once.
Export-PfxCertificate -Cert $leaf -FilePath $pfxPath -Password $password -ChainOption EndEntityCertOnly -Force | Out-Null

[pscustomobject]@{
  rootThumbprint = $root.Thumbprint
  leafThumbprint = $leaf.Thumbprint
  leafSha256 = ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($leaf.RawData))).ToLowerInvariant()
  ips = $ips
  generatedAt = (Get-Date).ToUniversalTime().ToString('o')
} | ConvertTo-Json | Set-Content -Encoding UTF8 $metadataPath
Write-Output $pfxPath

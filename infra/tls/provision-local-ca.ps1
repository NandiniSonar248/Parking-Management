param(
  [string]$Hostname = "park-b1.local",
  [string]$LanIp = "192.168.50.10",
  [string]$OutDir = "$PSScriptRoot\certs"
)

$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

# Requires OpenSSL (bundled with Git for Windows or OpenSSL Win64)
$caKey = Join-Path $OutDir "facility-root-ca.key"
$caCrt = Join-Path $OutDir "facility-root-ca.crt"
$srvKey = Join-Path $OutDir "server.key"
$srvCsr = Join-Path $OutDir "server.csr"
$srvCrt = Join-Path $OutDir "server.crt"
$extFile = Join-Path $OutDir "san.ext"

if (-not (Test-Path $caKey)) {
  openssl genrsa -out $caKey 4096
  openssl req -x509 -new -nodes -key $caKey -sha256 -days 3650 `
    -subj "/CN=Basement Parking Internal Root CA/O=SmartParking" -out $caCrt
}

@"
authorityKeyIdentifier=keyid,issuer
basicConstraints=CA:FALSE
keyUsage = digitalSignature, nonRepudiation, keyEncipherment, dataEncipherment
subjectAltName = @alt_names

[alt_names]
DNS.1 = $Hostname
DNS.2 = localhost
IP.1 = $LanIp
IP.2 = 127.0.0.1
"@ | Out-File -Encoding ascii $extFile

openssl genrsa -out $srvKey 2048
openssl req -new -key $srvKey -subj "/CN=$Hostname/O=SmartParking" -out $srvCsr
openssl x509 -req -in $srvCsr -CA $caCrt -CAkey $caKey -CAcreateserial `
  -out $srvCrt -days 825 -sha256 -extfile $extFile

Write-Host "Provisioned offline TLS certs in $OutDir"
Write-Host "Distribute ONLY $caCrt to authorized basement tablets/workstations."

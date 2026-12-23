param(
  [string]$DatabaseUrl = $env:DATABASE_URL,
  [string]$StoragePath = ".\storage-data\local",
  [string]$BackupRoot = ".\backups\local"
)

$ErrorActionPreference = "Stop"
if (-not $DatabaseUrl) {
  throw "DATABASE_URL must be set."
}

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$targetDir = Join-Path $BackupRoot $stamp
New-Item -ItemType Directory -Force -Path $targetDir | Out-Null

$pgDump = if (Get-Command pg_dump -ErrorAction SilentlyContinue) { "pg_dump" } else { "C:\Program Files\PostgreSQL\18\bin\pg_dump.exe" }
$sqlFile = Join-Path $targetDir "parking_local.sql"
& $pgDump --dbname="$DatabaseUrl" --file="$sqlFile" --no-owner --no-acl

if (Test-Path $StoragePath) {
  $filesArchive = Join-Path $targetDir "object_storage.zip"
  Compress-Archive -Path "$StoragePath\*" -DestinationPath $filesArchive -Force
}

Write-Host "Backup completed at $targetDir"

param(
  [Parameter(Mandatory = $true)][string]$BackupDir,
  [string]$DatabaseUrl = $env:DATABASE_URL,
  [string]$StoragePath = ".\storage-data\local"
)

$ErrorActionPreference = "Stop"
if (-not $DatabaseUrl) {
  throw "DATABASE_URL must be set."
}

$sqlFile = Join-Path $BackupDir "parking_local.sql"
if (-not (Test-Path $sqlFile)) {
  throw "SQL backup not found at $sqlFile"
}

$psql = if (Get-Command psql -ErrorAction SilentlyContinue) { "psql" } else { "C:\Program Files\PostgreSQL\18\bin\psql.exe" }
& $psql "$DatabaseUrl" -f "$sqlFile"

$filesArchive = Join-Path $BackupDir "object_storage.zip"
if (Test-Path $filesArchive) {
  New-Item -ItemType Directory -Force -Path $StoragePath | Out-Null
  Expand-Archive -Path $filesArchive -DestinationPath $StoragePath -Force
}

Write-Host "Restore completed from $BackupDir"

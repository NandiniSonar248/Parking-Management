# Disaster Recovery & Reliability Runbook

## 1. Automated & Manual Backups

- **Scheduled Backups:** `apps/local-server` runs a `node-cron` job (`BACKUP_CRON_SCHEDULE`, default every 6 hours) invoking `pg_dump` into `BACKUP_DIR`.
- **Full Snapshot (DB + Object Storage):**
  ```powershell
  ./infra/scripts/backup-local.ps1 -DatabaseUrl $env:DATABASE_URL
  ```

## 2. Restoration Procedure

1. Stop `apps/local-server` and `apps/cloud-server`.
2. Ensure target empty database exists (`createdb parking_local`).
3. Run restore script:
   ```powershell
   ./infra/scripts/restore-local.ps1 -BackupDir .\backups\local\<timestamp> -DatabaseUrl $env:DATABASE_URL
   ```
4. Restart `apps/local-server`. On startup, `recoverInterruptedSyncs()` resets any `PROCESSING` outbox rows back to `PENDING` so interrupted syncs resume idempotently.

## 3. Health & Disk Space Monitoring

- `GET /api/v1/health` reports PostgreSQL connectivity, object storage driver health, disk free percentage (`DISK_WARN_FREE_PERCENT`), and cloud sync configuration.
- Browser clients persist acknowledged submissions in IndexedDB (`Dexie.js`) across refreshes, tab closures, and device restarts, and flush automatically when LAN connectivity returns.

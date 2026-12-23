import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { Router, type Request, type Response } from 'express';
import { getPrismaClient } from '@parking/database';
import { PERMISSIONS } from '@parking/shared';
import { getEnv } from '../../config/env.js';
import { requireAuth, requireDevice, requirePermission } from '../../middleware/auth.js';
import { getObjectStorage } from '../../storage/objectStorage.js';
import { writeAuditLog } from '../../security/audit.js';

const execFileAsync = promisify(execFile);

export const opsRouter = Router();

async function getDiskMetrics(targetDir: string): Promise<{ freeBytes: number; totalBytes: number; freePercent: number } | null> {
  try {
    await fs.mkdir(targetDir, { recursive: true });
    if (typeof fs.statfs === 'function') {
      const stat = await fs.statfs(targetDir);
      const totalBytes = Number(stat.blocks) * Number(stat.bsize);
      const freeBytes = Number(stat.bavail) * Number(stat.bsize);
      const freePercent = totalBytes > 0 ? Number(((freeBytes / totalBytes) * 100).toFixed(2)) : 0;
      return { freeBytes, totalBytes, freePercent };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Public LAN health endpoint used by PWA devices to detect local server connectivity.
 */
opsRouter.get('/health', async (_req: Request, res: Response) => {
  const env = getEnv();
  const prisma = getPrismaClient();
  let dbOk = false;
  let dbError: string | undefined;

  try {
    await prisma.$queryRaw`SELECT 1`;
    dbOk = true;
  } catch (err) {
    dbError = (err as Error).message;
  }

  const storageHealth = await getObjectStorage().checkHealth();
  const disk = await getDiskMetrics(env.LOCAL_STORAGE_PATH);
  const diskLow = disk ? disk.freePercent < env.DISK_WARN_FREE_PERCENT : false;

  res.status(dbOk && storageHealth.ok ? 200 : 503).json({
    status: dbOk && storageHealth.ok ? 'HEALTHY' : 'DEGRADED',
    server: 'parking-local-server',
    timestamp: new Date().toISOString(),
    database: { ok: dbOk, error: dbError },
    storage: storageHealth,
    disk,
    diskLowWarning: diskLow,
    cloudSyncEnabled: env.CLOUD_SYNC_ENABLED,
  });
});

export async function runDatabaseBackup(): Promise<{ filePath: string; sizeBytes: number }> {
  const env = getEnv();
  const backupDir = path.resolve(env.BACKUP_DIR);
  await fs.mkdir(backupDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(backupDir, `parking_local_${stamp}.sql`);

  // Attempt pg_dump; if pg_dump is not on PATH, write a clear metadata snapshot error
  const pgDumpBin = process.env.PG_DUMP_PATH || 'pg_dump';
  await execFileAsync(pgDumpBin, ['--dbname', env.DATABASE_URL, '--file', filePath, '--no-owner', '--no-acl']);
  const stat = await fs.stat(filePath);
  return { filePath, sizeBytes: stat.size };
}

opsRouter.get(
  '/ops/backups',
  requireDevice,
  requireAuth,
  requirePermission(PERMISSIONS.BACKUP_MANAGE),
  async (_req: Request, res: Response, next) => {
    try {
      const env = getEnv();
      const backupDir = path.resolve(env.BACKUP_DIR);
      await fs.mkdir(backupDir, { recursive: true });
      const entries = await fs.readdir(backupDir);
      const files = await Promise.all(
        entries.map(async (name) => {
          const stat = await fs.stat(path.join(backupDir, name));
          return { name, sizeBytes: stat.size, createdAt: stat.birthtime };
        })
      );
      res.json({ backups: files.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()) });
    } catch (err) {
      next(err);
    }
  }
);

opsRouter.post(
  '/ops/backups/run',
  requireDevice,
  requireAuth,
  requirePermission(PERMISSIONS.BACKUP_MANAGE),
  async (req: Request, res: Response, next) => {
    try {
      const result = await runDatabaseBackup();
      const prisma = getPrismaClient();
      await writeAuditLog(prisma, {
        actorUserId: req.auth!.userId,
        deviceId: req.auth!.deviceId,
        action: 'DATABASE_BACKUP_CREATED',
        entityType: 'SYSTEM',
        ipAddress: req.ip,
        afterState: result,
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  }
);

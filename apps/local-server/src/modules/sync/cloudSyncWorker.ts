import crypto from 'node:crypto';
import { getPrismaClient } from '@parking/database';
import { calculateNextRetryDelayMs } from '@parking/shared';
import { getEnv } from '../../config/env.js';
import { getObjectStorage } from '../../storage/objectStorage.js';
import { emitFacilityEvent } from '../../socket/io.js';

let syncTimer: NodeJS.Timeout | null = null;
let isSyncRunning = false;

export interface CloudSyncSummary {
  enabled: boolean;
  cloudReachable: boolean;
  pushedOperations: number;
  pushedFiles: number;
  failedOperations: number;
  message: string;
}

/**
 * Recovers any SyncOperation rows left in PROCESSING if the local server restarted mid-sync.
 */
export async function recoverInterruptedSyncs(): Promise<number> {
  const prisma = getPrismaClient();
  const res = await prisma.syncOperation.updateMany({
    where: { syncStatus: 'PROCESSING' },
    data: { syncStatus: 'PENDING', lastError: 'Recovered after server restart' },
  });
  return res.count;
}

export async function triggerCloudSyncOnce(): Promise<CloudSyncSummary> {
  const env = getEnv();
  if (!env.CLOUD_SYNC_ENABLED) {
    return {
      enabled: false,
      cloudReachable: false,
      pushedOperations: 0,
      pushedFiles: 0,
      failedOperations: 0,
      message: 'Cloud sync is disabled (offline-only mode).',
    };
  }

  if (isSyncRunning) {
    return {
      enabled: true,
      cloudReachable: true,
      pushedOperations: 0,
      pushedFiles: 0,
      failedOperations: 0,
      message: 'Cloud sync already in progress.',
    };
  }

  isSyncRunning = true;
  const prisma = getPrismaClient();

  try {
    // 1. Check cloud health first (fail fast if basement has no internet)
    const healthRes = await fetch(`${env.CLOUD_API_URL}/api/v1/health`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!healthRes.ok) {
      return {
        enabled: true,
        cloudReachable: false,
        pushedOperations: 0,
        pushedFiles: 0,
        failedOperations: 0,
        message: `Cloud health check returned ${healthRes.status}.`,
      };
    }

    const facility = await prisma.parkingFacility.findFirst();
    if (!facility) {
      return {
        enabled: true,
        cloudReachable: true,
        pushedOperations: 0,
        pushedFiles: 0,
        failedOperations: 0,
        message: 'No local facility found.',
      };
    }

    // 2. Gather eligible PENDING / retry-ready FAILED operations in sequence order
    const now = new Date();
    const pendingOps = await prisma.syncOperation.findMany({
      where: {
        OR: [
          { syncStatus: 'PENDING' },
          { syncStatus: 'FAILED', nextRetryAt: { lte: now } },
        ],
      },
      orderBy: { sequenceNumber: 'asc' },
      take: 50,
    });

    let pushedOperations = 0;
    let failedOperations = 0;

    if (pendingOps.length > 0) {
      const ids = pendingOps.map((o) => o.id);
      await prisma.syncOperation.updateMany({
        where: { id: { in: ids } },
        data: { syncStatus: 'PROCESSING' },
      });

      const response = await fetch(`${env.CLOUD_API_URL}/api/v1/cloud-sync/ingest`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-facility-api-key': env.CLOUD_FACILITY_API_KEY,
        },
        body: JSON.stringify({
          facilityId: facility.id,
          facilityCode: facility.code,
          batchId: crypto.randomUUID(),
          operations: pendingOps.map((o) => ({
            id: o.id,
            idempotencyKey: o.idempotencyKey,
            entityType: o.entityType,
            entityId: o.entityId,
            operationType: o.operationType,
            deviceId: o.deviceId,
            sequenceNumber: o.sequenceNumber.toString(),
            payloadVersion: o.payloadVersion,
            payload: o.payload,
            createdAt: o.createdAt.toISOString(),
          })),
        }),
        signal: AbortSignal.timeout(15_000),
      });

      if (!response.ok) {
        const errText = await response.text();
        for (const op of pendingOps) {
          const delayMs = calculateNextRetryDelayMs(op.retryCount);
          await prisma.syncOperation.update({
            where: { id: op.id },
            data: {
              syncStatus: 'FAILED',
              retryCount: { increment: 1 },
              nextRetryAt: new Date(Date.now() + delayMs),
              lastError: `Cloud HTTP ${response.status}: ${errText.slice(0, 200)}`,
            },
          });
        }
        failedOperations = pendingOps.length;
      } else {
        const data = (await response.json()) as {
          ackedIds?: string[];
          lastSequenceAck?: string;
        };
        const acked = new Set(data.ackedIds ?? ids);
        for (const op of pendingOps) {
          if (acked.has(op.id)) {
            await prisma.syncOperation.update({
              where: { id: op.id },
              data: { syncStatus: 'SYNCED', lastError: null },
            });
            pushedOperations++;
          } else {
            const delayMs = calculateNextRetryDelayMs(op.retryCount);
            await prisma.syncOperation.update({
              where: { id: op.id },
              data: {
                syncStatus: 'FAILED',
                retryCount: { increment: 1 },
                nextRetryAt: new Date(Date.now() + delayMs),
                lastError: 'Cloud did not acknowledge operation.',
              },
            });
            failedOperations++;
          }
        }
      }
    }

    // 3. Synchronize locally stored files to Cloud S3/Storage
    let pushedFiles = 0;
    const unsyncedFiles = await prisma.fileMetadata.findMany({
      where: { uploadStatus: 'STORED_LOCAL', deletedAt: null },
      take: 10,
    });

    if (unsyncedFiles.length > 0) {
      const storage = getObjectStorage();
      for (const file of unsyncedFiles) {
        try {
          await prisma.fileMetadata.update({
            where: { id: file.id },
            data: { uploadStatus: 'SYNCING_CLOUD' },
          });
          const obj = await storage.getObjectStream(file.bucketName, file.objectKey);
          const chunks: Buffer[] = [];
          for await (const chunk of obj.stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const buffer = Buffer.concat(chunks);

          const uploadRes = await fetch(`${env.CLOUD_API_URL}/api/v1/cloud-sync/files`, {
            method: 'POST',
            headers: {
              'content-type': 'application/octet-stream',
              'x-facility-api-key': env.CLOUD_FACILITY_API_KEY,
              'x-file-id': file.id,
              'x-object-key': file.objectKey,
              'x-original-name': encodeURIComponent(file.originalName),
              'x-mime-type': file.detectedMimeType,
              'x-sha256': file.sha256Checksum,
              'x-facility-id': facility.id,
            },
            body: buffer,
            signal: AbortSignal.timeout(30_000),
          });

          if (uploadRes.ok) {
            await prisma.fileMetadata.update({
              where: { id: file.id },
              data: {
                uploadStatus: 'SYNCED_CLOUD',
                syncStatus: 'SYNCED',
                cloudSyncedAt: new Date(),
              },
            });
            pushedFiles++;
          } else {
            await prisma.fileMetadata.update({
              where: { id: file.id },
              data: { uploadStatus: 'STORED_LOCAL' },
            });
          }
        } catch {
          await prisma.fileMetadata.update({
            where: { id: file.id },
            data: { uploadStatus: 'STORED_LOCAL' },
          });
        }
      }
    }

    if (pushedOperations > 0 || pushedFiles > 0) {
      const existingCp = await prisma.syncCheckpoint.findFirst({
        where: { facilityId: facility.id, deviceId: null, direction: 'LOCAL_TO_CLOUD' },
      });
      if (existingCp) {
        await prisma.syncCheckpoint.update({
          where: { id: existingCp.id },
          data: { lastSyncedAt: new Date() },
        });
      } else {
        await prisma.syncCheckpoint.create({
          data: {
            facilityId: facility.id,
            deviceId: null,
            direction: 'LOCAL_TO_CLOUD',
            lastSyncedAt: new Date(),
          },
        });
      }
      emitFacilityEvent(facility.id, 'sync:cloud_updated', {
        pushedOperations,
        pushedFiles,
        syncedAt: new Date().toISOString(),
      });
    }

    return {
      enabled: true,
      cloudReachable: true,
      pushedOperations,
      pushedFiles,
      failedOperations,
      message: 'Cloud sync cycle finished.',
    };
  } catch (err) {
    return {
      enabled: true,
      cloudReachable: false,
      pushedOperations: 0,
      pushedFiles: 0,
      failedOperations: 0,
      message: err instanceof Error ? err.message : 'Cloud unreachable',
    };
  } finally {
    isSyncRunning = false;
  }
}

export function startCloudSyncLoop(): void {
  const env = getEnv();
  if (syncTimer) clearInterval(syncTimer);
  syncTimer = setInterval(() => {
    void triggerCloudSyncOnce();
  }, env.CLOUD_SYNC_INTERVAL_MS);
}

export function stopCloudSyncLoop(): void {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
}

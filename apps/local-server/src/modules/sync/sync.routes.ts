import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { getPrismaClient, type Prisma } from '@parking/database';
import {
  PERMISSIONS,
  normalizeRegistrationNumber,
  syncPushRequestSchema,
} from '@parking/shared';
import { requireAuth, requireDevice, requirePermission } from '../../middleware/auth.js';
import { computeBlindIndex, encryptPII } from '../../security/crypto.js';
import { writeAuditLog } from '../../security/audit.js';
import { performVehicleEntry, performVehicleExit } from '../sessions/sessions.service.js';
import { performRecordPayment, performRefund } from '../payments/payments.service.js';
import { AppError, paramStr } from '../../middleware/errorHandler.js';
import { triggerCloudSyncOnce } from './cloudSyncWorker.js';

export const syncRouter = Router();
syncRouter.use(requireDevice, requireAuth);

interface PushResultItem {
  operationId: string;
  idempotencyKey: string;
  status: 'SYNCED' | 'FAILED' | 'CONFLICT';
  error?: string;
  conflictReason?: string;
  serverRecord?: unknown;
}

/**
 * POST /api/v1/sync/push
 * Processes an ordered batch of client IndexedDB outbox operations into Local PostgreSQL.
 */
syncRouter.post('/push', requirePermission(PERMISSIONS.SYNC_TRIGGER), async (req: Request, res: Response, next) => {
  try {
    const parsed = syncPushRequestSchema.parse(req.body);
    if (parsed.deviceId !== req.auth!.deviceId) {
      throw new AppError(403, 'DEVICE_MISMATCH', 'Sync batch deviceId does not match authenticated device.');
    }

    const prisma = getPrismaClient();
    const results: PushResultItem[] = [];
    const failedOrConflictedOps = new Set<string>();

    for (const op of parsed.operations) {
      if (op.dependsOnId && failedOrConflictedOps.has(op.dependsOnId)) {
        results.push({
          operationId: op.id,
          idempotencyKey: op.idempotencyKey,
          status: 'FAILED',
          error: `Blocked by failed parent operation ${op.dependsOnId}`,
        });
        failedOrConflictedOps.add(op.id);
        continue;
      }

      // Check idempotency across previous sync pushes
      const alreadyProcessed = await prisma.syncOperation.findUnique({
        where: { idempotencyKey: op.idempotencyKey },
      });
      if (alreadyProcessed && alreadyProcessed.syncStatus === 'SYNCED') {
        results.push({
          operationId: op.id,
          idempotencyKey: op.idempotencyKey,
          status: 'SYNCED',
        });
        continue;
      }

      try {
        if (op.entityType === 'VEHICLE_OWNER') {
          const p = op.payload as Record<string, unknown>;
          const fullName = String(p.fullName ?? '');
          const phone = String(p.phone ?? '');
          const email = p.email ? String(p.email) : null;
          const notes = p.notes ? String(p.notes) : null;
          const phoneDigits = phone.replace(/\s+/g, '');

          await prisma.vehicleOwner.upsert({
            where: { id: op.entityId },
            update: {
              fullName,
              phoneEncrypted: encryptPII(phone),
              phoneHash: computeBlindIndex(phone),
              phoneLast4: phoneDigits.slice(-4).padStart(4, '*'),
              emailEncrypted: email ? encryptPII(email) : null,
              notes,
              version: { increment: 1 },
            },
            create: {
              id: op.entityId,
              fullName,
              phoneEncrypted: encryptPII(phone),
              phoneHash: computeBlindIndex(phone),
              phoneLast4: phoneDigits.slice(-4).padStart(4, '*'),
              emailEncrypted: email ? encryptPII(email) : null,
              notes,
              originDeviceId: req.auth!.deviceId,
            },
          });

          results.push({ operationId: op.id, idempotencyKey: op.idempotencyKey, status: 'SYNCED' });
        } else if (op.entityType === 'VEHICLE') {
          const p = op.payload as Record<string, unknown>;
          const regNo = normalizeRegistrationNumber(String(p.registrationNumber ?? ''));
          const existing = await prisma.vehicle.findUnique({ where: { id: op.entityId } });

          if (op.operationType === 'UPDATE' && existing) {
            if (existing.version !== op.payloadVersion) {
              await recordSyncConflict(prisma, op, req.auth!.deviceId, 'VERSION_MISMATCH', {
                serverVersion: existing.version,
                serverRecord: existing,
              });
              results.push({
                operationId: op.id,
                idempotencyKey: op.idempotencyKey,
                status: 'CONFLICT',
                conflictReason: `Version mismatch: server v${existing.version} vs client v${op.payloadVersion}`,
                serverRecord: existing,
              });
              failedOrConflictedOps.add(op.id);
              continue;
            }
            await prisma.vehicle.update({
              where: { id: existing.id },
              data: {
                vehicleType: (p.vehicleType as 'CAR' | 'BIKE' | 'SUV' | 'COMMERCIAL') ?? undefined,
                brand: p.brand !== undefined ? (p.brand as string | null) : undefined,
                model: p.model !== undefined ? (p.model as string | null) : undefined,
                color: p.color !== undefined ? (p.color as string | null) : undefined,
                version: { increment: 1 },
              },
            });
          } else {
            await prisma.vehicle.upsert({
              where: { registrationNumber: regNo },
              update: {},
              create: {
                id: op.entityId,
                registrationNumber: regNo,
                vehicleType: (p.vehicleType as 'CAR' | 'BIKE' | 'SUV' | 'COMMERCIAL') ?? 'CAR',
                brand: (p.brand as string | null) ?? null,
                model: (p.model as string | null) ?? null,
                color: (p.color as string | null) ?? null,
                ownerId: String(p.ownerId),
                originDeviceId: req.auth!.deviceId,
              },
            });
          }
          results.push({ operationId: op.id, idempotencyKey: op.idempotencyKey, status: 'SYNCED' });
        } else if (op.entityType === 'PARKING_SESSION' && op.operationType === 'ENTRY') {
          await performVehicleEntry(
            { ...op.payload, idempotencyKey: op.idempotencyKey, sessionId: op.entityId },
            { userId: req.auth!.userId, deviceId: req.auth!.deviceId, ipAddress: req.ip }
          );
          results.push({ operationId: op.id, idempotencyKey: op.idempotencyKey, status: 'SYNCED' });
        } else if (op.entityType === 'PARKING_SESSION' && op.operationType === 'EXIT') {
          await performVehicleExit(
            op.entityId,
            { ...op.payload, idempotencyKey: op.idempotencyKey },
            { userId: req.auth!.userId, deviceId: req.auth!.deviceId, ipAddress: req.ip }
          );
          results.push({ operationId: op.id, idempotencyKey: op.idempotencyKey, status: 'SYNCED' });
        } else if (op.entityType === 'PAYMENT_TRANSACTION' && op.operationType === 'PAYMENT') {
          await performRecordPayment(
            { ...op.payload, idempotencyKey: op.idempotencyKey, recordedOffline: true },
            { userId: req.auth!.userId, deviceId: req.auth!.deviceId, ipAddress: req.ip }
          );
          results.push({ operationId: op.id, idempotencyKey: op.idempotencyKey, status: 'SYNCED' });
        } else if (op.entityType === 'PAYMENT_TRANSACTION' && op.operationType === 'REFUND') {
          await performRefund(
            { ...op.payload, idempotencyKey: op.idempotencyKey },
            { userId: req.auth!.userId, deviceId: req.auth!.deviceId, ipAddress: req.ip }
          );
          results.push({ operationId: op.id, idempotencyKey: op.idempotencyKey, status: 'SYNCED' });
        } else if (op.entityType === 'CHAT_MESSAGE') {
          const p = op.payload as Record<string, unknown>;
          const channel = String(p.channel ?? 'FACILITY_GENERAL');
          const isCustomerChannel = channel === 'CUSTOMER';
          let vehicleId = (p.vehicleId as string | null) ?? null;
          let ownerId = (p.ownerId as string | null) ?? null;
          let registrationNumber = (p.registrationNumber as string | null) ?? null;

          if (vehicleId && (!ownerId || !registrationNumber)) {
            const v = await prisma.vehicle.findUnique({
              where: { id: vehicleId },
              select: { ownerId: true, registrationNumber: true },
            });
            if (v) {
              ownerId = ownerId ?? v.ownerId;
              registrationNumber = registrationNumber ?? v.registrationNumber;
            }
          }

          const createdAt =
            typeof p.createdAt === 'string' && !Number.isNaN(Date.parse(p.createdAt))
              ? new Date(p.createdAt)
              : new Date(op.createdAt);

          await prisma.chatMessage.upsert({
            where: { id: op.entityId },
            update: {},
            create: {
              id: op.entityId,
              sessionId: (p.sessionId as string | null) ?? null,
              vehicleId,
              ownerId,
              registrationNumber,
              senderUserId: req.auth!.userId,
              originDeviceId: req.auth!.deviceId,
              channel,
              messageText: String(p.messageText ?? ''),
              syncStatus: 'SYNCED',
              crmSyncStatus: isCustomerChannel ? 'PENDING' : null,
              createdAt,
            },
          });

          await prisma.syncOperation.upsert({
            where: { idempotencyKey: op.idempotencyKey },
            update: { syncStatus: 'SYNCED', lastError: null },
            create: {
              id: op.id,
              idempotencyKey: op.idempotencyKey,
              entityType: 'CHAT_MESSAGE',
              entityId: op.entityId,
              operationType: 'CREATE',
              deviceId: req.auth!.deviceId,
              payloadVersion: op.payloadVersion,
              payload: op.payload as Prisma.InputJsonValue,
              syncStatus: 'SYNCED',
            },
          });
          results.push({ operationId: op.id, idempotencyKey: op.idempotencyKey, status: 'SYNCED' });
        } else {
          results.push({
            operationId: op.id,
            idempotencyKey: op.idempotencyKey,
            status: 'FAILED',
            error: `Unsupported sync operation ${op.entityType}:${op.operationType}`,
          });
          failedOrConflictedOps.add(op.id);
        }
      } catch (err) {
        if (err instanceof AppError && err.statusCode === 409) {
          await recordSyncConflict(prisma, op, req.auth!.deviceId, err.code, {
            message: err.message,
            details: err.details,
          });
          results.push({
            operationId: op.id,
            idempotencyKey: op.idempotencyKey,
            status: 'CONFLICT',
            conflictReason: `${err.code}: ${err.message}`,
            serverRecord: err.details,
          });
          failedOrConflictedOps.add(op.id);
        } else {
          const message = err instanceof Error ? err.message : 'Unknown error';
          results.push({
            operationId: op.id,
            idempotencyKey: op.idempotencyKey,
            status: 'FAILED',
            error: message,
          });
          failedOrConflictedOps.add(op.id);
        }
      }
    }

    if (req.auth!.facilityId) {
      await prisma.syncCheckpoint.upsert({
        where: {
          facilityId_deviceId_direction: {
            facilityId: req.auth!.facilityId,
            deviceId: req.auth!.deviceId,
            direction: 'DEVICE_TO_LOCAL',
          },
        },
        update: {
          lastSyncedAt: new Date(),
          lastBatchId: crypto.randomUUID(),
        },
        create: {
          facilityId: req.auth!.facilityId,
          deviceId: req.auth!.deviceId,
          direction: 'DEVICE_TO_LOCAL',
          lastSyncedAt: new Date(),
          lastBatchId: crypto.randomUUID(),
        },
      });
    }

    // Automatically trigger Local -> Cloud sync whenever connectivity is available
    void triggerCloudSyncOnce();

    res.json({ results });
  } catch (err) {
    next(err);
  }
});

async function recordSyncConflict(
  prisma: ReturnType<typeof getPrismaClient>,
  op: {
    id: string;
    idempotencyKey: string;
    entityType: string;
    entityId: string;
    operationType: string;
    payloadVersion: number;
    payload: Record<string, unknown>;
  },
  deviceId: string,
  reason: string,
  details: unknown
) {
  await prisma.syncOperation.upsert({
    where: { idempotencyKey: op.idempotencyKey },
    update: {
      syncStatus: 'CONFLICT',
      conflictReason: `${reason}: ${JSON.stringify(details)}`,
    },
    create: {
      id: op.id,
      idempotencyKey: op.idempotencyKey,
      entityType: op.entityType as Prisma.SyncOperationCreateInput['entityType'],
      entityId: op.entityId,
      operationType: op.operationType as Prisma.SyncOperationCreateInput['operationType'],
      deviceId,
      payloadVersion: op.payloadVersion,
      payload: op.payload as Prisma.InputJsonValue,
      syncStatus: 'CONFLICT',
      conflictReason: `${reason}: ${JSON.stringify(details)}`,
    },
  });

  await prisma.notification.create({
    data: {
      severity: 'WARNING',
      category: 'SYNC_CONFLICT',
      title: `Sync Conflict on ${op.entityType}`,
      message: `${op.operationType} for ${op.entityId} flagged as CONFLICT (${reason}).`,
      metadata: details as Prisma.InputJsonValue,
    },
  });
}

/**
 * GET /api/v1/sync/pull
 * Hydrates client IndexedDB with latest authoritative local data.
 */
syncRouter.get('/pull', requirePermission(PERMISSIONS.FACILITY_VIEW), async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const facilityId = req.auth!.facilityId;
    const isSuperAdmin = req.auth!.role === 'SUPER_ADMIN';

    const facilities = await prisma.parkingFacility.findMany({
      where: isSuperAdmin || !facilityId ? { isActive: true } : { id: facilityId },
      include: {
        zones: { include: { slots: true, qrIdentifiers: true } },
        rates: { where: { isActive: true } },
        qrIdentifiers: true,
      },
      orderBy: { createdAt: 'asc' },
    });

    const facility =
      (facilityId ? facilities.find((f) => f.id === facilityId) : undefined) ?? facilities[0] ?? null;

    const oneYearAgo = new Date();
    oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);

    const [vehicles, sessions, payments, files, chatMessages] = await Promise.all([
      prisma.vehicle.findMany({
        where: { deletedAt: null },
        take: 1000,
        orderBy: { updatedAt: 'desc' },
        include: { owner: { select: { id: true, fullName: true, phoneLast4: true, version: true } } },
      }),
      prisma.parkingSession.findMany({
        where: {
          deletedAt: null,
          OR: [{ parkingStatus: 'PARKED' }, { entryTime: { gte: oneYearAgo } }],
        },
        take: 1500,
        orderBy: { entryTime: 'desc' },
        include: { qrIdentifier: true, slot: true },
      }),
      prisma.payment.findMany({
        where: { createdAt: { gte: oneYearAgo } },
        take: 1500,
        orderBy: { updatedAt: 'desc' },
        include: { transactions: true },
      }),
      prisma.fileMetadata.findMany({
        where: { deletedAt: null },
        take: 200,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.chatMessage.findMany({
        take: 100,
        orderBy: { createdAt: 'desc' },
        include: {
          sender: { select: { id: true, fullName: true } },
        },
      }),
    ]);

    res.json({
      pulledAt: new Date().toISOString(),
      facility,
      facilities,
      vehicles,
      sessions: sessions.map((s) => ({
        ...s,
        calculatedFee: Number(s.calculatedFee),
        discountAmount: Number(s.discountAmount),
        finalAmount: Number(s.finalAmount),
      })),
      payments: payments.map((p) => ({
        ...p,
        amountDue: Number(p.amountDue),
        amountPaid: Number(p.amountPaid),
        amountRefunded: Number(p.amountRefunded),
        transactions: p.transactions.map((t) => ({ ...t, amount: Number(t.amount) })),
      })),
      files: files.map((f) => ({ ...f, sizeBytes: Number(f.sizeBytes) })),
      chatMessages,
    });
  } catch (err) {
    next(err);
  }
});

syncRouter.get('/status', requirePermission(PERMISSIONS.FACILITY_VIEW), async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const [pending, processing, failed, conflict, synced, items, checkpoint] = await Promise.all([
      prisma.syncOperation.count({ where: { syncStatus: 'PENDING' } }),
      prisma.syncOperation.count({ where: { syncStatus: 'PROCESSING' } }),
      prisma.syncOperation.count({ where: { syncStatus: 'FAILED' } }),
      prisma.syncOperation.count({ where: { syncStatus: 'CONFLICT' } }),
      prisma.syncOperation.count({ where: { syncStatus: 'SYNCED' } }),
      prisma.syncOperation.findMany({
        where: { syncStatus: { in: ['PENDING', 'PROCESSING', 'FAILED', 'CONFLICT'] } },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.syncCheckpoint.findFirst({
        where: { facilityId: req.auth!.facilityId ?? undefined, direction: 'LOCAL_TO_CLOUD' },
      }),
    ]);

    res.json({
      counts: { pending, processing, failed, conflict, synced },
      lastCloudSyncAt: checkpoint?.lastSyncedAt ?? null,
      items: items.map((i) => ({ ...i, sequenceNumber: i.sequenceNumber.toString() })),
    });
  } catch (err) {
    next(err);
  }
});

syncRouter.post(
  '/conflicts/:id/resolve',
  requirePermission(PERMISSIONS.SYNC_RESOLVE_CONFLICT),
  async (req: Request, res: Response, next) => {
    try {
      const resolution = req.body?.resolution as string;
      if (!['ACCEPT_SERVER', 'DISCARD_PENDING', 'RETRY_WITH_SLOT'].includes(resolution)) {
        throw new AppError(400, 'INVALID_RESOLUTION', 'Unsupported conflict resolution action.');
      }

      const prisma = getPrismaClient();
      const opId = paramStr(req, 'id');
      const op = await prisma.syncOperation.findUnique({ where: { id: opId } });
      if (!op || op.syncStatus !== 'CONFLICT') {
        throw new AppError(404, 'CONFLICT_NOT_FOUND', 'Conflict sync operation not found.');
      }

      if (resolution === 'RETRY_WITH_SLOT' && typeof req.body?.newSlotId === 'string') {
        const nextPayload = { ...(op.payload as Record<string, unknown>), slotId: req.body.newSlotId };
        await performVehicleEntry(
          { ...nextPayload, idempotencyKey: crypto.randomUUID(), sessionId: op.entityId },
          { userId: req.auth!.userId, deviceId: req.auth!.deviceId, ipAddress: req.ip }
        );
      }

      const updated = await prisma.syncOperation.update({
        where: { id: opId },
        data: {
          syncStatus: 'SYNCED',
          conflictReason: `RESOLVED:${resolution}`,
        },
      });

      await writeAuditLog(prisma, {
        actorUserId: req.auth!.userId,
        deviceId: req.auth!.deviceId,
        action: 'SYNC_CONFLICT_RESOLVED',
        entityType: 'SYNC_OPERATION',
        entityId: opId,
        ipAddress: req.ip,
        afterState: { resolution },
      });

      res.json({
        operation: { ...updated, sequenceNumber: updated.sequenceNumber.toString() },
      });
    } catch (err) {
      next(err);
    }
  }
);

syncRouter.post(
  '/cloud/trigger',
  requirePermission(PERMISSIONS.SYNC_TRIGGER),
  async (_req: Request, res: Response, next) => {
    try {
      const outcome = await triggerCloudSyncOnce();
      res.json(outcome);
    } catch (err) {
      next(err);
    }
  }
);

import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { getPrismaClient, type Prisma } from '@parking/database';
import {
  PERMISSIONS,
  normalizeRegistrationNumber,
  vehicleInputSchema,
  vehicleUpdateSchema,
} from '@parking/shared';
import { requireAuth, requireDevice, requirePermission } from '../../middleware/auth.js';
import { computeBlindIndex, decryptPII, encryptPII } from '../../security/crypto.js';
import { writeAuditLog } from '../../security/audit.js';
import { emitFacilityEvent } from '../../socket/io.js';
import { AppError, paramStr } from '../../middleware/errorHandler.js';

export const vehiclesRouter = Router();
vehiclesRouter.use(requireDevice, requireAuth);

function maskPhone(last4: string): string {
  return `******${last4}`;
}

export function formatVehicleResponse(
  v: {
    id: string;
    registrationNumber: string;
    vehicleType: string;
    brand: string | null;
    model: string | null;
    color: string | null;
    version: number;
    syncStatus: string;
    createdAt: Date;
    updatedAt: Date;
    owner: {
      id: string;
      fullName: string;
      phoneEncrypted: string;
      phoneLast4: string;
      emailEncrypted: string | null;
      notes: string | null;
      version: number;
    };
    sessions?: Array<{
      id: string;
      sessionCode: string;
      parkingStatus: string;
      paymentStatus: string;
      entryTime: Date;
      exitTime: Date | null;
      slot: { id: string; slotNumber: string };
      qrIdentifier: { publicToken: string } | null;
    }>;
  },
  includeFullPii: boolean
) {
  let phone = maskPhone(v.owner.phoneLast4);
  let email: string | null = null;
  if (includeFullPii) {
    try {
      phone = decryptPII(v.owner.phoneEncrypted);
    } catch {
      phone = maskPhone(v.owner.phoneLast4);
    }
    if (v.owner.emailEncrypted) {
      try {
        email = decryptPII(v.owner.emailEncrypted);
      } catch {
        email = null;
      }
    }
  }

  return {
    id: v.id,
    registrationNumber: v.registrationNumber,
    vehicleType: v.vehicleType,
    brand: v.brand,
    model: v.model,
    color: v.color,
    version: v.version,
    syncStatus: v.syncStatus,
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
    owner: {
      id: v.owner.id,
      fullName: v.owner.fullName,
      phone,
      phoneLast4: v.owner.phoneLast4,
      email,
      notes: v.owner.notes,
      version: v.owner.version,
    },
    activeSession: v.sessions?.[0] ?? null,
  };
}

vehiclesRouter.get('/', requirePermission(PERMISSIONS.VEHICLE_READ), async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const slot = typeof req.query.slot === 'string' ? req.query.slot.trim() : '';
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const page = Math.max(1, Number(req.query.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize ?? 20)));

    const where: Prisma.VehicleWhereInput = { deletedAt: null };
    const orFilters: Prisma.VehicleWhereInput[] = [];

    if (q) {
      const normalizedPlate = normalizeRegistrationNumber(q);
      const phoneHash = computeBlindIndex(q);
      orFilters.push(
        { registrationNumber: { contains: normalizedPlate || q.toUpperCase(), mode: 'insensitive' } },
        { owner: { fullName: { contains: q, mode: 'insensitive' } } },
        { owner: { phoneHash } },
        { sessions: { some: { slot: { slotNumber: { contains: q, mode: 'insensitive' } } } } }
      );
      where.OR = orFilters;
    }

    if (slot) {
      where.sessions = {
        some: {
          parkingStatus: 'PARKED',
          slot: { slotNumber: { contains: slot, mode: 'insensitive' } },
        },
      };
    }

    if (status === 'PARKED') {
      where.sessions = { some: { parkingStatus: 'PARKED', deletedAt: null } };
    }

    const [total, items] = await Promise.all([
      prisma.vehicle.count({ where }),
      prisma.vehicle.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { updatedAt: 'desc' },
        include: {
          owner: true,
          sessions: {
            where: { deletedAt: null },
            orderBy: { entryTime: 'desc' },
            take: 1,
            include: {
              slot: { select: { id: true, slotNumber: true } },
              qrIdentifier: { select: { publicToken: true } },
            },
          },
        },
      }),
    ]);

    const canSeeFullPii = req.auth!.role !== 'SECURITY_STAFF';
    res.json({
      items: items.map((v) => formatVehicleResponse(v, canSeeFullPii)),
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
      },
    });
  } catch (err) {
    next(err);
  }
});

vehiclesRouter.get('/:id', requirePermission(PERMISSIONS.VEHICLE_READ), async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const vehicle = await prisma.vehicle.findFirst({
      where: { id: paramStr(req, 'id'), deletedAt: null },
      include: {
        owner: true,
        sessions: {
          where: { deletedAt: null },
          orderBy: { entryTime: 'desc' },
          take: 25,
          include: {
            slot: { select: { id: true, slotNumber: true } },
            qrIdentifier: { select: { publicToken: true } },
            payments: {
              include: { transactions: { orderBy: { recordedAt: 'desc' } } },
            },
          },
        },
        files: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!vehicle) {
      throw new AppError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');
    }

    const canSeeFullPii = req.auth!.role !== 'SECURITY_STAFF';
    res.json({
      vehicle: formatVehicleResponse(vehicle, canSeeFullPii),
      history: vehicle.sessions,
      files: vehicle.files.map((f) => ({
        ...f,
        sizeBytes: Number(f.sizeBytes),
      })),
    });
  } catch (err) {
    next(err);
  }
});

vehiclesRouter.post('/', requirePermission(PERMISSIONS.VEHICLE_WRITE), async (req: Request, res: Response, next) => {
  try {
    const parsed = vehicleInputSchema.parse(req.body);
    const prisma = getPrismaClient();
    const phoneDigits = parsed.owner.phone.replace(/\s+/g, '');
    const phoneLast4 = phoneDigits.slice(-4).padStart(4, '*');

    const result = await prisma.$transaction(async (tx) => {
      const existingVehicle = await tx.vehicle.findUnique({
        where: { registrationNumber: parsed.registrationNumber },
      });
      if (existingVehicle && !existingVehicle.deletedAt) {
        throw new AppError(
          409,
          'VEHICLE_ALREADY_EXISTS',
          `Vehicle ${parsed.registrationNumber} is already registered.`
        );
      }

      const ownerId = parsed.owner.id ?? crypto.randomUUID();
      const owner = await tx.vehicleOwner.create({
        data: {
          id: ownerId,
          fullName: parsed.owner.fullName,
          phoneEncrypted: encryptPII(parsed.owner.phone),
          phoneHash: computeBlindIndex(parsed.owner.phone),
          phoneLast4,
          emailEncrypted: parsed.owner.email ? encryptPII(parsed.owner.email) : null,
          notes: parsed.owner.notes ?? null,
          originDeviceId: req.auth!.deviceId,
          syncStatus: 'PENDING',
        },
      });

      const vehicleId = parsed.id ?? crypto.randomUUID();
      const vehicle = await tx.vehicle.create({
        data: {
          id: vehicleId,
          registrationNumber: parsed.registrationNumber,
          vehicleType: parsed.vehicleType,
          brand: parsed.brand ?? null,
          model: parsed.model ?? null,
          color: parsed.color ?? null,
          ownerId: owner.id,
          originDeviceId: req.auth!.deviceId,
          syncStatus: 'PENDING',
        },
        include: { owner: true },
      });

      const ownerSyncOp = await tx.syncOperation.create({
        data: {
          idempotencyKey: crypto.randomUUID(),
          entityType: 'VEHICLE_OWNER',
          entityId: owner.id,
          operationType: 'CREATE',
          deviceId: req.auth!.deviceId,
          payloadVersion: 1,
          payload: {
            id: owner.id,
            fullName: owner.fullName,
            phoneEncrypted: owner.phoneEncrypted,
            phoneHash: owner.phoneHash,
            phoneLast4: owner.phoneLast4,
            emailEncrypted: owner.emailEncrypted,
            notes: owner.notes,
          },
          syncStatus: 'PENDING',
        },
      });

      await tx.syncOperation.create({
        data: {
          idempotencyKey: crypto.randomUUID(),
          entityType: 'VEHICLE',
          entityId: vehicle.id,
          operationType: 'CREATE',
          deviceId: req.auth!.deviceId,
          dependsOnId: ownerSyncOp.id,
          payloadVersion: 1,
          payload: {
            id: vehicle.id,
            registrationNumber: vehicle.registrationNumber,
            vehicleType: vehicle.vehicleType,
            brand: vehicle.brand,
            model: vehicle.model,
            color: vehicle.color,
            ownerId: vehicle.ownerId,
          },
          syncStatus: 'PENDING',
        },
      });

      await writeAuditLog(tx, {
        actorUserId: req.auth!.userId,
        deviceId: req.auth!.deviceId,
        action: 'VEHICLE_REGISTERED',
        entityType: 'VEHICLE',
        entityId: vehicle.id,
        ipAddress: req.ip,
        afterState: { registrationNumber: vehicle.registrationNumber, vehicleType: vehicle.vehicleType },
      });

      return vehicle;
    });

    if (req.auth!.facilityId) {
      emitFacilityEvent(req.auth!.facilityId, 'vehicle:registered', {
        id: result.id,
        registrationNumber: result.registrationNumber,
      });
    }

    res.status(201).json({ vehicle: formatVehicleResponse(result, true) });
  } catch (err) {
    next(err);
  }
});

vehiclesRouter.patch('/:id', requirePermission(PERMISSIONS.VEHICLE_WRITE), async (req: Request, res: Response, next) => {
  try {
    const parsed = vehicleUpdateSchema.parse(req.body);
    const prisma = getPrismaClient();
    const vehicleId = paramStr(req, 'id');

    const updated = await prisma.$transaction(async (tx) => {
      const current = await tx.vehicle.findFirst({
        where: { id: vehicleId, deletedAt: null },
        include: { owner: true },
      });
      if (!current) {
        throw new AppError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');
      }
      if (current.version !== parsed.expectedVersion) {
        throw new AppError(409, 'VERSION_CONFLICT', 'Vehicle has been modified elsewhere.', {
          expectedVersion: parsed.expectedVersion,
          currentVersion: current.version,
          serverRecord: formatVehicleResponse(current, true),
        });
      }

      if (parsed.ownerName || parsed.ownerPhone) {
        const phoneDigits = parsed.ownerPhone?.replace(/\s+/g, '');
        await tx.vehicleOwner.update({
          where: { id: current.ownerId },
          data: {
            fullName: parsed.ownerName ?? undefined,
            phoneEncrypted: parsed.ownerPhone ? encryptPII(parsed.ownerPhone) : undefined,
            phoneHash: parsed.ownerPhone ? computeBlindIndex(parsed.ownerPhone) : undefined,
            phoneLast4: phoneDigits ? phoneDigits.slice(-4).padStart(4, '*') : undefined,
            version: { increment: 1 },
            syncStatus: 'PENDING',
          },
        });
      }

      const nextVehicle = await tx.vehicle.update({
        where: { id: vehicleId },
        data: {
          vehicleType: parsed.vehicleType ?? undefined,
          brand: parsed.brand ?? undefined,
          model: parsed.model ?? undefined,
          color: parsed.color ?? undefined,
          version: { increment: 1 },
          syncStatus: 'PENDING',
        },
        include: { owner: true },
      });

      await tx.syncOperation.create({
        data: {
          idempotencyKey: crypto.randomUUID(),
          entityType: 'VEHICLE',
          entityId: nextVehicle.id,
          operationType: 'UPDATE',
          deviceId: req.auth!.deviceId,
          payloadVersion: nextVehicle.version,
          payload: {
            id: nextVehicle.id,
            vehicleType: nextVehicle.vehicleType,
            brand: nextVehicle.brand,
            model: nextVehicle.model,
            color: nextVehicle.color,
          },
          syncStatus: 'PENDING',
        },
      });

      await writeAuditLog(tx, {
        actorUserId: req.auth!.userId,
        deviceId: req.auth!.deviceId,
        action: 'VEHICLE_UPDATED',
        entityType: 'VEHICLE',
        entityId: vehicleId,
        ipAddress: req.ip,
        beforeState: { version: current.version, color: current.color },
        afterState: { version: nextVehicle.version, color: nextVehicle.color },
      });

      return nextVehicle;
    });

    res.json({ vehicle: formatVehicleResponse(updated, true) });
  } catch (err) {
    next(err);
  }
});

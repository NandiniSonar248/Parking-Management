import { Router, type Request, type Response } from 'express';
import { getPrismaClient, type VehicleType } from '@parking/database';
import {
  PERMISSIONS,
  addSlotsBatchSchema,
  createFacilitySchema,
  createZoneWithSlotsSchema,
  parkingRateSchema,
} from '@parking/shared';
import { getEnv } from '../../config/env.js';
import { requireAuth, requireDevice, requirePermission } from '../../middleware/auth.js';
import { AppError, paramStr } from '../../middleware/errorHandler.js';
import { writeAuditLog } from '../../security/audit.js';
import { emitFacilityEvent } from '../../socket/io.js';

export const facilitiesRouter = Router();

facilitiesRouter.use(requireDevice, requireAuth);

/**
 * GET /api/v1/facilities
 * Lists all basement facilities with zone/slot/staff counts and permanent facility QRs.
 */
facilitiesRouter.get('/', requirePermission(PERMISSIONS.FACILITY_VIEW), async (_req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const facilities = await prisma.parkingFacility.findMany({
      orderBy: { createdAt: 'asc' },
      include: {
        zones: {
          orderBy: { code: 'asc' },
          include: {
            _count: { select: { slots: true } },
            qrIdentifiers: { where: { isActive: true, qrType: 'PERMANENT_ZONE' } },
          },
        },
        qrIdentifiers: { where: { isActive: true, qrType: 'PERMANENT_FACILITY' } },
        _count: { select: { users: true, devices: true, sessions: true } },
      },
    });
    res.json({ facilities });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/facilities
 * Creates a new basement parking facility, its permanent non-PII QR, and default pricing rates.
 */
facilitiesRouter.post('/', requirePermission(PERMISSIONS.FACILITY_CONFIGURE), async (req: Request, res: Response, next) => {
  try {
    const parsed = createFacilitySchema.parse(req.body);
    const prisma = getPrismaClient();
    const env = getEnv();

    const existing = await prisma.parkingFacility.findUnique({ where: { code: parsed.code } });
    if (existing) {
      throw new AppError(409, 'FACILITY_EXISTS', `Basement code ${parsed.code} already exists.`);
    }

    const permanentToken = `FAC-${parsed.code}`;

    const facility = await prisma.$transaction(async (tx) => {
      const created = await tx.parkingFacility.create({
        data: {
          code: parsed.code,
          name: parsed.name,
          address: parsed.address ?? null,
          timezone: parsed.timezone,
          localOriginUrl: parsed.localOriginUrl ?? env.LOCAL_ORIGIN_URL,
          totalCapacity: 0,
          isActive: true,
        },
      });

      await tx.qRIdentifier.create({
        data: {
          qrType: 'PERMANENT_FACILITY',
          publicToken: permanentToken,
          facilityId: created.id,
          isActive: true,
        },
      });

      const defaultRates: Array<{
        vehicleType: VehicleType;
        name: string;
        baseFee: number;
        hourlyRate: number;
        dailyMaxRate: number;
      }> = [
        { vehicleType: 'BIKE', name: 'Two-Wheeler Standard', baseFee: 20, hourlyRate: 15, dailyMaxRate: 120 },
        { vehicleType: 'CAR', name: 'Car Standard', baseFee: 50, hourlyRate: 30, dailyMaxRate: 300 },
        { vehicleType: 'SUV', name: 'SUV Standard', baseFee: 70, hourlyRate: 40, dailyMaxRate: 400 },
        { vehicleType: 'COMMERCIAL', name: 'Commercial Standard', baseFee: 100, hourlyRate: 60, dailyMaxRate: 600 },
      ];

      for (const rate of defaultRates) {
        await tx.parkingRate.create({
          data: {
            facilityId: created.id,
            vehicleType: rate.vehicleType,
            name: rate.name,
            currency: 'INR',
            gracePeriodMins: 15,
            baseFee: rate.baseFee,
            hourlyRate: rate.hourlyRate,
            dailyMaxRate: rate.dailyMaxRate,
            isActive: true,
          },
        });
      }

      await writeAuditLog(tx, {
        actorUserId: req.auth!.userId,
        deviceId: req.auth!.deviceId,
        action: 'FACILITY_CREATED',
        entityType: 'PARKING_FACILITY',
        entityId: created.id,
        ipAddress: req.ip,
        afterState: { code: created.code, name: created.name, permanentToken },
      });

      return tx.parkingFacility.findUniqueOrThrow({
        where: { id: created.id },
        include: {
          qrIdentifiers: true,
          zones: true,
          rates: true,
        },
      });
    });

    res.status(201).json({ facility });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/facilities/:facilityId/zones
 * Creates a zone inside a basement, generates its permanent QR, and provisions initial slots.
 */
facilitiesRouter.post('/:facilityId/zones', requirePermission(PERMISSIONS.FACILITY_CONFIGURE), async (req: Request, res: Response, next) => {
  try {
    const facilityId = paramStr(req, 'facilityId');
    const parsed = createZoneWithSlotsSchema.parse(req.body);
    const prisma = getPrismaClient();

    const facility = await prisma.parkingFacility.findUnique({ where: { id: facilityId } });
    if (!facility) {
      throw new AppError(404, 'FACILITY_NOT_FOUND', 'Basement facility not found.');
    }

    const totalNewSlots = parsed.carSlots + parsed.bikeSlots + parsed.suvSlots + parsed.commercialSlots;
    const zoneQrToken = `ZONE-${facility.code}-${parsed.code}`;

    const zone = await prisma.$transaction(async (tx) => {
      const createdZone = await tx.parkingZone.create({
        data: {
          facilityId,
          code: parsed.code,
          name: parsed.name,
          floorLevel: parsed.floorLevel,
          capacity: totalNewSlots,
        },
      });

      await tx.qRIdentifier.create({
        data: {
          qrType: 'PERMANENT_ZONE',
          publicToken: zoneQrToken,
          facilityId,
          zoneId: createdZone.id,
          isActive: true,
        },
      });

      const slotGroups: Array<{ type: VehicleType; tag: string; count: number }> = [
        { type: 'CAR', tag: 'CAR', count: parsed.carSlots },
        { type: 'BIKE', tag: 'BK', count: parsed.bikeSlots },
        { type: 'SUV', tag: 'SUV', count: parsed.suvSlots },
        { type: 'COMMERCIAL', tag: 'CM', count: parsed.commercialSlots },
      ];

      for (const grp of slotGroups) {
        for (let i = 1; i <= grp.count; i++) {
          await tx.parkingSlot.create({
            data: {
              zoneId: createdZone.id,
              slotNumber: `${parsed.floorLevel}-${parsed.code}-${grp.tag}-${String(i).padStart(2, '0')}`,
              vehicleType: grp.type,
              status: 'AVAILABLE',
            },
          });
        }
      }

      const facilitySlotCount = await tx.parkingSlot.count({
        where: { zone: { facilityId } },
      });

      await tx.parkingFacility.update({
        where: { id: facilityId },
        data: { totalCapacity: facilitySlotCount },
      });

      await writeAuditLog(tx, {
        actorUserId: req.auth!.userId,
        deviceId: req.auth!.deviceId,
        action: 'ZONE_CREATED',
        entityType: 'PARKING_ZONE',
        entityId: createdZone.id,
        ipAddress: req.ip,
        afterState: { facilityCode: facility.code, zoneCode: createdZone.code, slotsCreated: totalNewSlots },
      });

      return tx.parkingZone.findUniqueOrThrow({
        where: { id: createdZone.id },
        include: { slots: true, qrIdentifiers: true },
      });
    });

    emitFacilityEvent(facilityId, 'facility:updated', { facilityId, zoneId: zone.id });
    res.status(201).json({ zone });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/facilities/zones/:zoneId/slots
 * Adds additional slots to an existing zone.
 */
facilitiesRouter.post('/zones/:zoneId/slots', requirePermission(PERMISSIONS.FACILITY_CONFIGURE), async (req: Request, res: Response, next) => {
  try {
    const zoneId = paramStr(req, 'zoneId');
    const parsed = addSlotsBatchSchema.parse(req.body);
    const prisma = getPrismaClient();

    const zone = await prisma.parkingZone.findUnique({
      where: { id: zoneId },
      include: { slots: true },
    });
    if (!zone) {
      throw new AppError(404, 'ZONE_NOT_FOUND', 'Parking zone not found.');
    }

    const createdSlots = await prisma.$transaction(async (tx) => {
      const existingCount = zone.slots.length;
      const inserted = [];
      for (let i = 1; i <= parsed.count; i++) {
        const slotNumber = `${parsed.prefix}-${String(existingCount + i).padStart(3, '0')}`;
        const slot = await tx.parkingSlot.create({
          data: {
            zoneId,
            slotNumber,
            vehicleType: parsed.vehicleType,
            status: 'AVAILABLE',
          },
        });
        inserted.push(slot);
      }

      const zoneSlotCount = await tx.parkingSlot.count({ where: { zoneId } });
      await tx.parkingZone.update({ where: { id: zoneId }, data: { capacity: zoneSlotCount } });

      const facilitySlotCount = await tx.parkingSlot.count({
        where: { zone: { facilityId: zone.facilityId } },
      });
      await tx.parkingFacility.update({
        where: { id: zone.facilityId },
        data: { totalCapacity: facilitySlotCount },
      });

      return inserted;
    });

    res.status(201).json({ slots: createdSlots });
  } catch (err) {
    next(err);
  }
});

facilitiesRouter.get('/overview', requirePermission(PERMISSIONS.FACILITY_VIEW), async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const facilityId = (req.query.facilityId as string | undefined) || req.auth!.facilityId;

    const facility = facilityId
      ? await prisma.parkingFacility.findUnique({
          where: { id: facilityId },
          include: {
            zones: {
              include: {
                slots: { orderBy: { slotNumber: 'asc' } },
                qrIdentifiers: { where: { isActive: true } },
              },
            },
            rates: { where: { isActive: true } },
            qrIdentifiers: { where: { isActive: true, qrType: 'PERMANENT_FACILITY' } },
          },
        })
      : await prisma.parkingFacility.findFirst({
          include: {
            zones: {
              include: {
                slots: { orderBy: { slotNumber: 'asc' } },
                qrIdentifiers: { where: { isActive: true } },
              },
            },
            rates: { where: { isActive: true } },
            qrIdentifiers: { where: { isActive: true, qrType: 'PERMANENT_FACILITY' } },
          },
        });

    if (!facility) {
      res.status(404).json({ error: 'FACILITY_NOT_FOUND', message: 'No facility configured.' });
      return;
    }

    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    const [
      totalSlots,
      occupiedSlots,
      availableSlots,
      parkedVehicles,
      todayEntries,
      todayExits,
      todayPaymentsAgg,
      pendingPaymentsCount,
      pendingSyncCount,
      failedSyncCount,
      conflictSyncCount,
      lastCloudCheckpoint,
    ] = await Promise.all([
      prisma.parkingSlot.count({ where: { zone: { facilityId: facility.id } } }),
      prisma.parkingSlot.count({ where: { zone: { facilityId: facility.id }, status: 'OCCUPIED' } }),
      prisma.parkingSlot.count({ where: { zone: { facilityId: facility.id }, status: 'AVAILABLE' } }),
      prisma.parkingSession.count({
        where: { facilityId: facility.id, parkingStatus: 'PARKED', deletedAt: null },
      }),
      prisma.parkingSession.count({
        where: { facilityId: facility.id, entryTime: { gte: startOfDay }, deletedAt: null },
      }),
      prisma.parkingSession.count({
        where: { facilityId: facility.id, exitTime: { gte: startOfDay }, deletedAt: null },
      }),
      prisma.paymentTransaction.aggregate({
        _sum: { amount: true },
        where: {
          transactionType: 'PAYMENT',
          recordedAt: { gte: startOfDay },
          payment: { session: { facilityId: facility.id } },
        },
      }),
      prisma.payment.count({
        where: {
          session: { facilityId: facility.id },
          paymentStatus: { in: ['UNPAID', 'PARTIALLY_PAID', 'OVERDUE'] },
        },
      }),
      prisma.syncOperation.count({ where: { syncStatus: 'PENDING' } }),
      prisma.syncOperation.count({ where: { syncStatus: 'FAILED' } }),
      prisma.syncOperation.count({ where: { syncStatus: 'CONFLICT' } }),
      prisma.syncCheckpoint.findFirst({
        where: { facilityId: facility.id, direction: 'LOCAL_TO_CLOUD' },
      }),
    ]);

    res.json({
      facility,
      metrics: {
        totalCapacity: totalSlots || facility.totalCapacity,
        occupiedSlots,
        availableSlots,
        parkedVehicles,
        todayEntries,
        todayExits,
        todayRecordedPaymentsTotal: Number(todayPaymentsAgg._sum.amount ?? 0),
        pendingPaymentsCount,
        pendingSyncCount,
        failedSyncCount,
        conflictSyncCount,
        lastCloudSyncAt: lastCloudCheckpoint?.lastSyncedAt ?? null,
      },
    });
  } catch (err) {
    next(err);
  }
});

facilitiesRouter.post('/rates', requirePermission(PERMISSIONS.RATE_CONFIGURE), async (req: Request, res: Response, next) => {
  try {
    const parsed = parkingRateSchema.parse(req.body);
    const prisma = getPrismaClient();

    const rate = await prisma.$transaction(async (tx) => {
      await tx.parkingRate.updateMany({
        where: { facilityId: parsed.facilityId, vehicleType: parsed.vehicleType, isActive: true },
        data: { isActive: false },
      });

      const created = await tx.parkingRate.create({
        data: {
          facilityId: parsed.facilityId,
          vehicleType: parsed.vehicleType,
          name: parsed.name,
          currency: parsed.currency,
          gracePeriodMins: parsed.gracePeriodMins,
          baseFee: parsed.baseFee,
          hourlyRate: parsed.hourlyRate,
          dailyMaxRate: parsed.dailyMaxRate,
          isActive: true,
        },
      });

      await writeAuditLog(tx, {
        actorUserId: req.auth!.userId,
        deviceId: req.auth!.deviceId,
        action: 'PARKING_RATE_UPDATED',
        entityType: 'PARKING_RATE',
        entityId: created.id,
        ipAddress: req.ip,
        afterState: parsed,
      });

      return created;
    });

    emitFacilityEvent(parsed.facilityId, 'rate:updated', rate);
    res.status(201).json({ rate });
  } catch (err) {
    next(err);
  }
});

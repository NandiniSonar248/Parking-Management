import crypto from 'node:crypto';
import { getPrismaClient, type Prisma } from '@parking/database';
import {
  calculateParkingFee,
  generateOpaqueSessionToken,
  parkingEntrySchema,
  parkingExitSchema,
  type RateSnapshot,
} from '@parking/shared';
import { computeBlindIndex, encryptPII } from '../../security/crypto.js';
import { writeAuditLog } from '../../security/audit.js';
import { emitFacilityEvent } from '../../socket/io.js';
import { AppError } from '../../middleware/errorHandler.js';

export interface EntryActorContext {
  userId: string | null;
  deviceId: string;
  ipAddress?: string | null;
}

function generateSessionCode(entryTime: Date): string {
  const datePart = entryTime.toISOString().slice(0, 10).replace(/-/g, '');
  const randPart = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `PK-${datePart}-${randPart}`;
}

export async function performVehicleEntry(
  rawInput: unknown,
  actor: EntryActorContext
) {
  const parsed = parkingEntrySchema.parse(rawInput);
  const prisma = getPrismaClient();

  // Idempotency check via append-only ParkingEventLog
  const existingEvent = await prisma.parkingEventLog.findUnique({
    where: { idempotencyKey: parsed.idempotencyKey },
    include: {
      session: {
        include: {
          vehicle: { include: { owner: true } },
          slot: true,
          qrIdentifier: true,
          payments: true,
        },
      },
    },
  });

  if (existingEvent) {
    return { session: existingEvent.session, deduplicated: true };
  }

  const entryTime = parsed.entryTime ? new Date(parsed.entryTime) : new Date();

  const session = await prisma.$transaction(async (tx) => {
    // 1. Resolve or create Vehicle
    let vehicleId = parsed.vehicleId;
    let vehicleRecord = vehicleId
      ? await tx.vehicle.findFirst({ where: { id: vehicleId, deletedAt: null } })
      : null;

    if (!vehicleRecord && parsed.vehicle) {
      vehicleRecord = await tx.vehicle.findUnique({
        where: { registrationNumber: parsed.vehicle.registrationNumber },
      });

      if (!vehicleRecord) {
        const phoneDigits = parsed.vehicle.owner.phone.replace(/\s+/g, '');
        const owner = await tx.vehicleOwner.create({
          data: {
            id: parsed.vehicle.owner.id ?? crypto.randomUUID(),
            fullName: parsed.vehicle.owner.fullName,
            phoneEncrypted: encryptPII(parsed.vehicle.owner.phone),
            phoneHash: computeBlindIndex(parsed.vehicle.owner.phone),
            phoneLast4: phoneDigits.slice(-4).padStart(4, '*'),
            emailEncrypted: parsed.vehicle.owner.email ? encryptPII(parsed.vehicle.owner.email) : null,
            notes: parsed.vehicle.owner.notes ?? null,
            originDeviceId: actor.deviceId,
            syncStatus: 'PENDING',
          },
        });

        vehicleRecord = await tx.vehicle.create({
          data: {
            id: parsed.vehicle.id ?? crypto.randomUUID(),
            registrationNumber: parsed.vehicle.registrationNumber,
            vehicleType: parsed.vehicle.vehicleType,
            brand: parsed.vehicle.brand ?? null,
            model: parsed.vehicle.model ?? null,
            color: parsed.vehicle.color ?? null,
            ownerId: owner.id,
            originDeviceId: actor.deviceId,
            syncStatus: 'PENDING',
          },
        });
      }
      vehicleId = vehicleRecord.id;
    }

    if (!vehicleRecord || !vehicleId) {
      throw new AppError(400, 'VEHICLE_REQUIRED', 'Either an existing vehicleId or vehicle details are required.');
    }

    // 2. Prevent duplicate active parking session for the same vehicle
    const activeForVehicle = await tx.parkingSession.findFirst({
      where: { vehicleId, parkingStatus: 'PARKED', deletedAt: null },
      include: { slot: true },
    });

    if (activeForVehicle) {
      throw new AppError(
        409,
        'DUPLICATE_ACTIVE_SESSION',
        `Vehicle ${vehicleRecord.registrationNumber} is already parked in slot ${activeForVehicle.slot.slotNumber}.`,
        { existingSessionId: activeForVehicle.id, slotNumber: activeForVehicle.slot.slotNumber }
      );
    }

    // 3. Verify and lock ParkingSlot atomically
    const slot = await tx.parkingSlot.findUnique({
      where: { id: parsed.slotId },
      include: { zone: true },
    });
    if (!slot || slot.zone.facilityId !== parsed.facilityId) {
      throw new AppError(404, 'SLOT_NOT_FOUND', 'Parking slot not found in this facility.');
    }
    if (slot.status !== 'AVAILABLE') {
      throw new AppError(
        409,
        'SLOT_UNAVAILABLE',
        `Slot ${slot.slotNumber} is currently ${slot.status}.`,
        { slotId: slot.id, slotNumber: slot.slotNumber, status: slot.status }
      );
    }

    // 4. Fetch active ParkingRate and capture immutable rateSnapshot
    const activeRate = await tx.parkingRate.findFirst({
      where: {
        facilityId: parsed.facilityId,
        vehicleType: vehicleRecord.vehicleType,
        isActive: true,
      },
      orderBy: { effectiveFrom: 'desc' },
    });
    if (!activeRate) {
      throw new AppError(
        400,
        'RATE_NOT_CONFIGURED',
        `No active parking rate configured for ${vehicleRecord.vehicleType}.`
      );
    }

    const rateSnapshot: RateSnapshot = {
      rateId: activeRate.id,
      name: activeRate.name,
      vehicleType: activeRate.vehicleType,
      currency: activeRate.currency,
      gracePeriodMins: activeRate.gracePeriodMins,
      baseFee: Number(activeRate.baseFee),
      hourlyRate: Number(activeRate.hourlyRate),
      dailyMaxRate: Number(activeRate.dailyMaxRate),
      capturedAt: entryTime.toISOString(),
    };

    // 5. Occupy slot with optimistic version check
    const slotUpdate = await tx.parkingSlot.updateMany({
      where: { id: slot.id, status: 'AVAILABLE', version: slot.version },
      data: { status: 'OCCUPIED', version: { increment: 1 } },
    });
    if (slotUpdate.count !== 1) {
      throw new AppError(409, 'SLOT_RACE_CONFLICT', `Slot ${slot.slotNumber} was claimed concurrently.`);
    }

    const sessionId = parsed.sessionId ?? crypto.randomUUID();
    const sessionCode = generateSessionCode(entryTime);
    const qrToken = parsed.qrPublicToken ?? generateOpaqueSessionToken();

    const createdSession = await tx.parkingSession.create({
      data: {
        id: sessionId,
        sessionCode,
        facilityId: parsed.facilityId,
        vehicleId,
        slotId: slot.id,
        rateId: activeRate.id,
        rateSnapshot: rateSnapshot as unknown as Prisma.InputJsonValue,
        entryTime,
        parkingStatus: 'PARKED',
        paymentStatus: 'UNPAID',
        entryDeviceId: actor.deviceId,
        syncStatus: 'PENDING',
      },
    });

    await tx.qRIdentifier.create({
      data: {
        qrType: 'VEHICLE_SESSION',
        publicToken: qrToken,
        facilityId: parsed.facilityId,
        sessionId: createdSession.id,
        isActive: true,
      },
    });

    const receiptNumber = `RCPT-${sessionCode}`;
    await tx.payment.create({
      data: {
        sessionId: createdSession.id,
        receiptNumber,
        amountDue: 0,
        amountPaid: 0,
        currency: activeRate.currency,
        paymentStatus: 'UNPAID',
        syncStatus: 'PENDING',
      },
    });

    await tx.parkingEventLog.create({
      data: {
        sessionId: createdSession.id,
        eventType: 'VEHICLE_ENTRY',
        deviceId: actor.deviceId,
        actorUserId: actor.userId,
        idempotencyKey: parsed.idempotencyKey,
        occurredAt: entryTime,
        payload: {
          vehicleId,
          slotId: slot.id,
          rateSnapshot: rateSnapshot as unknown as Prisma.InputJsonValue,
          qrToken,
        } as Prisma.InputJsonValue,
      },
    });

    await tx.syncOperation.create({
      data: {
        idempotencyKey: parsed.idempotencyKey,
        entityType: 'PARKING_SESSION',
        entityId: createdSession.id,
        operationType: 'ENTRY',
        deviceId: actor.deviceId,
        payloadVersion: 1,
        payload: {
          sessionId: createdSession.id,
          sessionCode,
          facilityId: parsed.facilityId,
          vehicleId,
          slotId: slot.id,
          rateId: activeRate.id,
          rateSnapshot: rateSnapshot as unknown as Prisma.InputJsonValue,
          entryTime: entryTime.toISOString(),
          qrToken,
        } as Prisma.InputJsonValue,
        syncStatus: 'PENDING',
      },
    });

    await writeAuditLog(tx, {
      actorUserId: actor.userId,
      deviceId: actor.deviceId,
      action: 'PARKING_SESSION_ENTRY',
      entityType: 'PARKING_SESSION',
      entityId: createdSession.id,
      ipAddress: actor.ipAddress,
      afterState: { sessionCode, registrationNumber: vehicleRecord.registrationNumber, slotNumber: slot.slotNumber },
    });

    return tx.parkingSession.findUniqueOrThrow({
      where: { id: createdSession.id },
      include: {
        vehicle: { include: { owner: true } },
        slot: true,
        qrIdentifier: true,
        payments: true,
      },
    });
  });

  emitFacilityEvent(parsed.facilityId, 'session:entry', {
    sessionId: session.id,
    sessionCode: session.sessionCode,
    slotId: session.slotId,
    slotNumber: session.slot.slotNumber,
    registrationNumber: session.vehicle.registrationNumber,
  });

  return { session, deduplicated: false };
}

export async function performVehicleExit(
  sessionId: string,
  rawInput: unknown,
  actor: EntryActorContext
) {
  const parsed = parkingExitSchema.parse(rawInput);
  const prisma = getPrismaClient();

  const existingEvent = await prisma.parkingEventLog.findUnique({
    where: { idempotencyKey: parsed.idempotencyKey },
    include: {
      session: {
        include: {
          vehicle: { include: { owner: true } },
          slot: true,
          qrIdentifier: true,
          payments: { include: { transactions: true } },
        },
      },
    },
  });

  if (existingEvent) {
    return { session: existingEvent.session, deduplicated: true };
  }

  const exitTime = parsed.exitTime ? new Date(parsed.exitTime) : new Date();

  const updated = await prisma.$transaction(async (tx) => {
    const current = await tx.parkingSession.findFirst({
      where: { id: sessionId, deletedAt: null },
      include: { payments: true, slot: true, vehicle: true },
    });

    if (!current) {
      throw new AppError(404, 'SESSION_NOT_FOUND', 'Parking session not found.');
    }
    if (current.parkingStatus !== 'PARKED') {
      throw new AppError(409, 'SESSION_NOT_ACTIVE', `Session is already ${current.parkingStatus}.`);
    }

    const rateSnapshot = current.rateSnapshot as unknown as RateSnapshot;
    const fee = calculateParkingFee(current.entryTime, exitTime, rateSnapshot);
    const discount = Math.min(parsed.discountAmount, fee.calculatedFee);
    const finalAmount = Math.max(0, Number((fee.calculatedFee - discount).toFixed(2)));

    const paymentRecord = current.payments[0];
    const alreadyPaid = paymentRecord ? Number(paymentRecord.amountPaid) : 0;
    let nextPaymentStatus = current.paymentStatus;
    if (finalAmount === 0 || alreadyPaid >= finalAmount) {
      nextPaymentStatus = 'PAID';
    } else if (alreadyPaid > 0) {
      nextPaymentStatus = 'PARTIALLY_PAID';
    } else {
      nextPaymentStatus = 'UNPAID';
    }

    if (paymentRecord) {
      await tx.payment.update({
        where: { id: paymentRecord.id },
        data: {
          amountDue: finalAmount,
          paymentStatus: nextPaymentStatus,
          version: { increment: 1 },
          syncStatus: 'PENDING',
        },
      });
    }

    await tx.parkingSlot.update({
      where: { id: current.slotId },
      data: { status: 'AVAILABLE', version: { increment: 1 } },
    });

    await tx.parkingSession.update({
      where: { id: current.id },
      data: {
        exitTime,
        durationMinutes: fee.durationMinutes,
        calculatedFee: fee.calculatedFee,
        discountAmount: discount,
        finalAmount,
        parkingStatus: 'EXITED',
        paymentStatus: nextPaymentStatus,
        exitDeviceId: actor.deviceId,
        version: { increment: 1 },
        syncStatus: 'PENDING',
      },
    });

    await tx.parkingEventLog.create({
      data: {
        sessionId: current.id,
        eventType: 'VEHICLE_EXIT',
        deviceId: actor.deviceId,
        actorUserId: actor.userId,
        idempotencyKey: parsed.idempotencyKey,
        occurredAt: exitTime,
        payload: {
          durationMinutes: fee.durationMinutes,
          calculatedFee: fee.calculatedFee,
          discountAmount: discount,
          finalAmount,
        },
      },
    });

    await tx.syncOperation.create({
      data: {
        idempotencyKey: parsed.idempotencyKey,
        entityType: 'PARKING_SESSION',
        entityId: current.id,
        operationType: 'EXIT',
        deviceId: actor.deviceId,
        payloadVersion: current.version + 1,
        payload: {
          sessionId: current.id,
          exitTime: exitTime.toISOString(),
          durationMinutes: fee.durationMinutes,
          calculatedFee: fee.calculatedFee,
          discountAmount: discount,
          finalAmount,
          paymentStatus: nextPaymentStatus,
        },
        syncStatus: 'PENDING',
      },
    });

    await writeAuditLog(tx, {
      actorUserId: actor.userId,
      deviceId: actor.deviceId,
      action: 'PARKING_SESSION_EXIT',
      entityType: 'PARKING_SESSION',
      entityId: current.id,
      ipAddress: actor.ipAddress,
      afterState: { finalAmount, durationMinutes: fee.durationMinutes, paymentStatus: nextPaymentStatus },
    });

    return tx.parkingSession.findUniqueOrThrow({
      where: { id: current.id },
      include: {
        vehicle: { include: { owner: true } },
        slot: true,
        qrIdentifier: true,
        payments: { include: { transactions: true } },
      },
    });
  });

  emitFacilityEvent(updated.facilityId, 'session:exit', {
    sessionId: updated.id,
    slotId: updated.slotId,
    slotNumber: updated.slot.slotNumber,
    finalAmount: Number(updated.finalAmount),
    paymentStatus: updated.paymentStatus,
  });

  return { session: updated, deduplicated: false };
}

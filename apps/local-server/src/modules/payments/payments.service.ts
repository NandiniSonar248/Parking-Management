import crypto from 'node:crypto';
import { getPrismaClient } from '@parking/database';
import {
  calculateParkingFee,
  recordPaymentSchema,
  refundPaymentSchema,
  type RateSnapshot,
} from '@parking/shared';
import { writeAuditLog } from '../../security/audit.js';
import { emitFacilityEvent } from '../../socket/io.js';
import { AppError } from '../../middleware/errorHandler.js';

export interface PaymentActor {
  userId: string | null;
  deviceId: string;
  ipAddress?: string | null;
}

export async function performRecordPayment(rawInput: unknown, actor: PaymentActor) {
  const parsed = recordPaymentSchema.parse(rawInput);
  const prisma = getPrismaClient();

  const existingTx = await prisma.paymentTransaction.findUnique({
    where: { idempotencyKey: parsed.idempotencyKey },
    include: { payment: { include: { session: true, transactions: true } } },
  });

  if (existingTx) {
    return {
      payment: existingTx.payment,
      transaction: existingTx,
      deduplicated: true,
    };
  }

  const result = await prisma.$transaction(async (tx) => {
    const session = await tx.parkingSession.findFirst({
      where: { id: parsed.sessionId, deletedAt: null },
      include: { payments: true },
    });
    if (!session) {
      throw new AppError(404, 'SESSION_NOT_FOUND', 'Parking session not found.');
    }

    let payment = session.payments[0];
    const now = new Date();
    const rateSnapshot = session.rateSnapshot as unknown as RateSnapshot;
    const computedDue =
      session.parkingStatus === 'EXITED'
        ? Number(session.finalAmount)
        : calculateParkingFee(session.entryTime, now, rateSnapshot).calculatedFee;

    if (!payment) {
      payment = await tx.payment.create({
        data: {
          sessionId: session.id,
          receiptNumber: `RCPT-${session.sessionCode}`,
          amountDue: computedDue,
          amountPaid: 0,
          currency: rateSnapshot.currency,
          paymentStatus: 'UNPAID',
          syncStatus: 'PENDING',
        },
      });
    }

    // IMPORTANT RULE:
    // Never mark an online payment as verified merely because the user is offline.
    // Offline-recorded payments (and unverified gateway entries) stay RECORDED_LOCALLY.
    const isOfflineOrGatewayUnverified =
      parsed.recordedOffline || parsed.method === 'ONLINE_GATEWAY';
    const verificationState = isOfflineOrGatewayUnverified
      ? 'RECORDED_LOCALLY'
      : parsed.method === 'CASH'
        ? 'RECORDED_LOCALLY' // Even cash awaits supervisor/local-server closeout or explicit verify
        : 'RECORDED_LOCALLY';

    const recordedTx = await tx.paymentTransaction.create({
      data: {
        paymentId: payment.id,
        idempotencyKey: parsed.idempotencyKey,
        transactionType: 'PAYMENT',
        method: parsed.method,
        amount: parsed.amount,
        verificationState,
        externalReference: parsed.externalReference ?? null,
        notes: parsed.notes ?? null,
        recordedByUserId: actor.userId,
        recordedByDeviceId: actor.deviceId,
        recordedAt: now,
        syncStatus: 'PENDING',
      },
    });

    const effectiveDue = Math.max(Number(payment.amountDue), computedDue);
    const newPaid = Number(payment.amountPaid) + parsed.amount;
    const netPaid = Math.max(0, newPaid - Number(payment.amountRefunded));
    const nextStatus =
      netPaid >= effectiveDue && effectiveDue >= 0
        ? 'PAID'
        : netPaid > 0
          ? 'PARTIALLY_PAID'
          : 'UNPAID';

    const updatedPayment = await tx.payment.update({
      where: { id: payment.id },
      data: {
        amountDue: effectiveDue,
        amountPaid: newPaid,
        paymentStatus: nextStatus,
        version: { increment: 1 },
        syncStatus: 'PENDING',
      },
      include: { transactions: { orderBy: { recordedAt: 'desc' } } },
    });

    await tx.parkingSession.update({
      where: { id: session.id },
      data: { paymentStatus: nextStatus, syncStatus: 'PENDING' },
    });

    await tx.parkingEventLog.create({
      data: {
        sessionId: session.id,
        eventType: 'PAYMENT_RECORDED',
        deviceId: actor.deviceId,
        actorUserId: actor.userId,
        idempotencyKey: parsed.idempotencyKey,
        occurredAt: now,
        payload: {
          paymentId: payment.id,
          transactionId: recordedTx.id,
          method: parsed.method,
          amount: parsed.amount,
          verificationState,
        },
      },
    });

    await tx.syncOperation.create({
      data: {
        idempotencyKey: parsed.idempotencyKey,
        entityType: 'PAYMENT_TRANSACTION',
        entityId: recordedTx.id,
        operationType: 'PAYMENT',
        deviceId: actor.deviceId,
        payloadVersion: updatedPayment.version,
        payload: {
          sessionId: session.id,
          paymentId: payment.id,
          transactionId: recordedTx.id,
          method: parsed.method,
          amount: parsed.amount,
          verificationState,
          externalReference: parsed.externalReference ?? null,
          recordedAt: now.toISOString(),
        },
        syncStatus: 'PENDING',
      },
    });

    await writeAuditLog(tx, {
      actorUserId: actor.userId,
      deviceId: actor.deviceId,
      action: 'PAYMENT_RECORDED',
      entityType: 'PAYMENT',
      entityId: payment.id,
      ipAddress: actor.ipAddress,
      afterState: {
        amount: parsed.amount,
        method: parsed.method,
        verificationState,
        paymentStatus: nextStatus,
      },
    });

    return { payment: updatedPayment, transaction: recordedTx, facilityId: session.facilityId };
  });

  emitFacilityEvent(result.facilityId, 'payment:recorded', {
    paymentId: result.payment.id,
    sessionId: result.payment.sessionId,
    paymentStatus: result.payment.paymentStatus,
    amountPaid: Number(result.payment.amountPaid),
  });

  return { payment: result.payment, transaction: result.transaction, deduplicated: false };
}

export async function performRefund(rawInput: unknown, actor: PaymentActor) {
  const parsed = refundPaymentSchema.parse(rawInput);
  const prisma = getPrismaClient();

  const existingTx = await prisma.paymentTransaction.findUnique({
    where: { idempotencyKey: parsed.idempotencyKey },
  });
  if (existingTx) {
    return { transaction: existingTx, deduplicated: true };
  }

  return prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({
      where: { id: parsed.paymentId },
      include: { session: true },
    });
    if (!payment) {
      throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment record not found.');
    }

    const refundableBalance = Number(payment.amountPaid) - Number(payment.amountRefunded);
    if (parsed.amount > refundableBalance) {
      throw new AppError(
        400,
        'REFUND_EXCEEDS_PAID',
        `Refund amount (${parsed.amount}) exceeds refundable balance (${refundableBalance}).`
      );
    }

    const now = new Date();
    const refundTx = await tx.paymentTransaction.create({
      data: {
        paymentId: payment.id,
        idempotencyKey: parsed.idempotencyKey,
        transactionType: 'REFUND',
        method: 'CASH',
        amount: parsed.amount,
        verificationState: 'RECORDED_LOCALLY',
        notes: parsed.reason,
        recordedByUserId: actor.userId,
        recordedByDeviceId: actor.deviceId,
        recordedAt: now,
        syncStatus: 'PENDING',
      },
    });

    const newRefunded = Number(payment.amountRefunded) + parsed.amount;
    const netPaid = Number(payment.amountPaid) - newRefunded;
    const nextStatus =
      newRefunded >= Number(payment.amountPaid)
        ? 'REFUNDED'
        : netPaid >= Number(payment.amountDue)
          ? 'PAID'
          : 'PARTIALLY_PAID';

    const updatedPayment = await tx.payment.update({
      where: { id: payment.id },
      data: {
        amountRefunded: newRefunded,
        paymentStatus: nextStatus,
        version: { increment: 1 },
        syncStatus: 'PENDING',
      },
      include: { transactions: true },
    });

    await tx.parkingSession.update({
      where: { id: payment.sessionId },
      data: { paymentStatus: nextStatus, syncStatus: 'PENDING' },
    });

    await tx.parkingEventLog.create({
      data: {
        sessionId: payment.sessionId,
        eventType: 'REFUND_ISSUED',
        deviceId: actor.deviceId,
        actorUserId: actor.userId,
        idempotencyKey: parsed.idempotencyKey,
        occurredAt: now,
        payload: { paymentId: payment.id, amount: parsed.amount, reason: parsed.reason },
      },
    });

    await tx.syncOperation.create({
      data: {
        idempotencyKey: crypto.randomUUID(),
        entityType: 'PAYMENT_TRANSACTION',
        entityId: refundTx.id,
        operationType: 'REFUND',
        deviceId: actor.deviceId,
        payloadVersion: updatedPayment.version,
        payload: {
          paymentId: payment.id,
          transactionId: refundTx.id,
          amount: parsed.amount,
          reason: parsed.reason,
        },
        syncStatus: 'PENDING',
      },
    });

    await writeAuditLog(tx, {
      actorUserId: actor.userId,
      deviceId: actor.deviceId,
      action: 'PAYMENT_REFUND_ISSUED',
      entityType: 'PAYMENT',
      entityId: payment.id,
      ipAddress: actor.ipAddress,
      afterState: { refundAmount: parsed.amount, reason: parsed.reason },
    });

    return { payment: updatedPayment, transaction: refundTx, deduplicated: false };
  });
}

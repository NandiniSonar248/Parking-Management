import { Router, type Request, type Response } from 'express';
import { getPrismaClient } from '@parking/database';
import { PERMISSIONS } from '@parking/shared';
import { requireAuth, requireDevice, requirePermission } from '../../middleware/auth.js';
import { writeAuditLog } from '../../security/audit.js';
import { performRecordPayment, performRefund } from './payments.service.js';
import { AppError, paramStr } from '../../middleware/errorHandler.js';

export const paymentsRouter = Router();
paymentsRouter.use(requireDevice, requireAuth);

paymentsRouter.get('/', requirePermission(PERMISSIONS.PAYMENT_VIEW), async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const page = Math.max(1, Number(req.query.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize ?? 25)));

    const where = status
      ? { paymentStatus: status as 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'REFUNDED' | 'OVERDUE' }
      : {};

    const [total, payments] = await Promise.all([
      prisma.payment.count({ where }),
      prisma.payment.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { updatedAt: 'desc' },
        include: {
          session: {
            select: {
              id: true,
              sessionCode: true,
              entryTime: true,
              exitTime: true,
              parkingStatus: true,
              vehicle: { select: { registrationNumber: true, vehicleType: true } },
              slot: { select: { slotNumber: true } },
            },
          },
          transactions: { orderBy: { recordedAt: 'desc' } },
        },
      }),
    ]);

    res.json({
      items: payments.map((p) => ({
        ...p,
        amountDue: Number(p.amountDue),
        amountPaid: Number(p.amountPaid),
        amountRefunded: Number(p.amountRefunded),
        transactions: p.transactions.map((t) => ({ ...t, amount: Number(t.amount) })),
      })),
      pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
    });
  } catch (err) {
    next(err);
  }
});

paymentsRouter.post('/', requirePermission(PERMISSIONS.PAYMENT_RECORD), async (req: Request, res: Response, next) => {
  try {
    const result = await performRecordPayment(req.body, {
      userId: req.auth!.userId,
      deviceId: req.auth!.deviceId,
      ipAddress: req.ip,
    });
    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (err) {
    next(err);
  }
});

paymentsRouter.post('/refund', requirePermission(PERMISSIONS.PAYMENT_REFUND), async (req: Request, res: Response, next) => {
  try {
    const result = await performRefund(req.body, {
      userId: req.auth!.userId,
      deviceId: req.auth!.deviceId,
      ipAddress: req.ip,
    });
    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (err) {
    next(err);
  }
});

paymentsRouter.post(
  '/transactions/:id/verify',
  requirePermission(PERMISSIONS.PAYMENT_VERIFY),
  async (req: Request, res: Response, next) => {
    try {
      const prisma = getPrismaClient();
      const txId = paramStr(req, 'id');
      const existing = await prisma.paymentTransaction.findUnique({ where: { id: txId } });
      if (!existing) {
        throw new AppError(404, 'TRANSACTION_NOT_FOUND', 'Payment transaction not found.');
      }

      const updated = await prisma.$transaction(async (tx) => {
        const resTx = await tx.paymentTransaction.update({
          where: { id: txId },
          data: {
            verificationState: 'VERIFIED',
            verifiedAt: new Date(),
            syncStatus: 'PENDING',
          },
        });
        await writeAuditLog(tx, {
          actorUserId: req.auth!.userId,
          deviceId: req.auth!.deviceId,
          action: 'PAYMENT_TRANSACTION_VERIFIED',
          entityType: 'PAYMENT_TRANSACTION',
          entityId: txId,
          ipAddress: req.ip,
        });
        return resTx;
      });

      res.json({ transaction: { ...updated, amount: Number(updated.amount) } });
    } catch (err) {
      next(err);
    }
  }
);

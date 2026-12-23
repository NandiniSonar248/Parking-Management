import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { getPrismaClient } from '@parking/database';
import { PERMISSIONS, chatMessageSchema } from '@parking/shared';
import { requireAuth, requireDevice, requirePermission } from '../../middleware/auth.js';
import { AppError, paramStr } from '../../middleware/errorHandler.js';
import { emitFacilityEvent } from '../../socket/io.js';
import { deliverOne } from '../crm/worker.js';

export const chatRouter = Router();
chatRouter.use(requireDevice, requireAuth);

chatRouter.get('/', requirePermission(PERMISSIONS.FACILITY_VIEW), async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    const vehicleId = typeof req.query.vehicleId === 'string' ? req.query.vehicleId : undefined;
    const channel = typeof req.query.channel === 'string' ? req.query.channel : undefined;

    const messages = await prisma.chatMessage.findMany({
      where: {
        sessionId: sessionId ?? undefined,
        vehicleId: vehicleId ?? undefined,
        channel: channel ?? undefined,
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        sender: { select: { id: true, username: true, fullName: true } },
      },
    });
    res.json({ messages: messages.reverse() });
  } catch (err) {
    next(err);
  }
});

chatRouter.post('/', requirePermission(PERMISSIONS.CHAT_PARTICIPATE), async (req: Request, res: Response, next) => {
  try {
    const parsed = chatMessageSchema.parse(req.body);
    const prisma = getPrismaClient();
    const messageId = parsed.id ?? crypto.randomUUID();
    const isCustomerChannel = parsed.channel === 'CUSTOMER';

    const message = await prisma.$transaction(async (tx) => {
      let vehicleId = parsed.vehicleId ?? null;
      let ownerId = parsed.ownerId ?? null;
      let registrationNumber = parsed.registrationNumber ?? null;

      if (vehicleId && (!ownerId || !registrationNumber)) {
        const v = await tx.vehicle.findUnique({
          where: { id: vehicleId },
          select: { ownerId: true, registrationNumber: true },
        });
        if (v) {
          ownerId = ownerId ?? v.ownerId;
          registrationNumber = registrationNumber ?? v.registrationNumber;
        }
      }

      const created = await tx.chatMessage.create({
        data: {
          id: messageId,
          sessionId: parsed.sessionId ?? null,
          vehicleId,
          ownerId,
          registrationNumber,
          senderUserId: req.auth!.userId,
          originDeviceId: req.auth!.deviceId,
          channel: parsed.channel,
          messageText: parsed.messageText,
          syncStatus: 'PENDING',
          crmSyncStatus: isCustomerChannel ? 'PENDING' : null,
          ...(parsed.createdAt ? { createdAt: new Date(parsed.createdAt) } : {}),
        },
        include: {
          sender: { select: { id: true, username: true, fullName: true } },
        },
      });

      await tx.syncOperation.create({
        data: {
          idempotencyKey: crypto.randomUUID(),
          entityType: 'CHAT_MESSAGE',
          entityId: created.id,
          operationType: 'CREATE',
          deviceId: req.auth!.deviceId,
          payloadVersion: 1,
          payload: {
            id: created.id,
            sessionId: created.sessionId,
            vehicleId: created.vehicleId,
            ownerId: created.ownerId,
            registrationNumber: created.registrationNumber,
            channel: created.channel,
            messageText: created.messageText,
            senderUserId: created.senderUserId,
            createdAt: created.createdAt.toISOString(),
          },
          syncStatus: 'PENDING',
        },
      });

      return created;
    });

    if (req.auth!.facilityId) {
      emitFacilityEvent(req.auth!.facilityId, 'chat:message', message);
    }

    res.status(201).json({ message });
  } catch (err) {
    next(err);
  }
});

/**
 * Retry Zoho CRM synchronization independently for a customer-specific chat message
 * without affecting PostgreSQL synchronization state.
 */
chatRouter.post(
  '/:id/retry-crm',
  requirePermission(PERMISSIONS.CHAT_PARTICIPATE),
  async (req: Request, res: Response, next) => {
    try {
      const id = paramStr(req, 'id');
      const prisma = getPrismaClient();
      const msg = await prisma.chatMessage.findUnique({ where: { id } });
      if (!msg) {
        throw new AppError(404, 'CHAT_NOT_FOUND', 'Chat message not found.');
      }
      if (msg.channel !== 'CUSTOMER') {
        throw new AppError(400, 'NOT_CUSTOMER_CHAT', 'Only customer-specific messages sync to Zoho CRM.');
      }
      if (msg.crmSyncStatus === 'SYNCED') {
        res.json({ message: msg, alreadySynced: true });
        return;
      }

      const updated = await prisma.chatMessage.update({
        where: { id },
        data: { crmSyncStatus: 'PENDING', crmLastError: null },
        include: {
          sender: { select: { id: true, username: true, fullName: true } },
        },
      });

      // Also reset the crm_sync.jobs row to immediate retry if it exists
      try {
        await prisma.$executeRaw`
          UPDATE crm_sync.jobs
          SET state='pending', due=now(), reason=NULL, lease=NULL
          WHERE kind='chat' AND source=${id}::uuid AND state<>'sent'
        `;
      } catch {
        // Ignore if crm_sync schema is not installed in test/minimal environments
      }

      void deliverOne(prisma).catch(() => {});

      res.json({ message: updated, queued: true });
    } catch (err) {
      next(err);
    }
  }
);

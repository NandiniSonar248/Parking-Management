import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { getPrismaClient } from '@parking/database';
import { PERMISSIONS, chatMessageSchema } from '@parking/shared';
import { requireAuth, requireDevice, requirePermission } from '../../middleware/auth.js';
import { emitFacilityEvent } from '../../socket/io.js';

export const chatRouter = Router();
chatRouter.use(requireDevice, requireAuth);

chatRouter.get('/', requirePermission(PERMISSIONS.FACILITY_VIEW), async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    const channel = typeof req.query.channel === 'string' ? req.query.channel : undefined;

    const messages = await prisma.chatMessage.findMany({
      where: {
        sessionId: sessionId ?? undefined,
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

    const message = await prisma.$transaction(async (tx) => {
      const created = await tx.chatMessage.create({
        data: {
          id: messageId,
          sessionId: parsed.sessionId ?? null,
          senderUserId: req.auth!.userId,
          originDeviceId: req.auth!.deviceId,
          channel: parsed.channel,
          messageText: parsed.messageText,
          syncStatus: 'PENDING',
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
            channel: created.channel,
            messageText: created.messageText,
            senderUserId: created.senderUserId,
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

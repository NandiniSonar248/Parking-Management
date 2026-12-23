import { Router, type Request, type Response } from 'express';
import { getPrismaClient } from '@parking/database';
import { PERMISSIONS, registerDeviceSchema } from '@parking/shared';
import { requireAuth, requireDevice, requirePermission } from '../../middleware/auth.js';
import { generateOpaqueToken, hashSha256 } from '../../security/crypto.js';
import { writeAuditLog } from '../../security/audit.js';
import { AppError, paramStr } from '../../middleware/errorHandler.js';

export const devicesRouter = Router();

/**
 * POST /api/v1/devices/request-enrollment
 * Unauthenticated LAN device requests registration (status = PENDING_APPROVAL).
 * An admin must approve it before the device can authenticate users.
 */
devicesRouter.post('/request-enrollment', async (req: Request, res: Response, next) => {
  try {
    const parsed = registerDeviceSchema.parse(req.body);
    const prisma = getPrismaClient();

    const existing = await prisma.device.findUnique({ where: { deviceCode: parsed.deviceCode } });
    if (existing) {
      throw new AppError(409, 'DEVICE_EXISTS', `Device code ${parsed.deviceCode} is already registered.`);
    }

    const deviceSecret = generateOpaqueToken(32);
    const device = await prisma.device.create({
      data: {
        facilityId: parsed.facilityId,
        deviceCode: parsed.deviceCode,
        name: parsed.name,
        deviceType: parsed.deviceType,
        publicKeyOrHash: hashSha256(deviceSecret),
        status: 'PENDING_APPROVAL',
      },
    });

    await writeAuditLog(prisma, {
      deviceId: device.id,
      action: 'DEVICE_ENROLLMENT_REQUESTED',
      entityType: 'DEVICE',
      entityId: device.id,
      ipAddress: req.ip,
      afterState: { deviceCode: device.deviceCode, status: device.status },
    });

    res.status(201).json({
      device: {
        id: device.id,
        deviceCode: device.deviceCode,
        name: device.name,
        status: device.status,
      },
      // Returned once at enrollment time for the device to store locally
      deviceSecret,
    });
  } catch (err) {
    next(err);
  }
});

devicesRouter.get(
  '/',
  requireDevice,
  requireAuth,
  requirePermission(PERMISSIONS.DEVICE_MANAGE),
  async (_req: Request, res: Response, next) => {
    try {
      const prisma = getPrismaClient();
      const devices = await prisma.device.findMany({
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          facilityId: true,
          facility: { select: { id: true, code: true, name: true } },
          deviceCode: true,
          name: true,
          deviceType: true,
          status: true,
          lastSeenAt: true,
          createdAt: true,
        },
      });
      res.json({ devices });
    } catch (err) {
      next(err);
    }
  }
);

devicesRouter.post(
  '/provision',
  requireDevice,
  requireAuth,
  requirePermission(PERMISSIONS.DEVICE_MANAGE),
  async (req: Request, res: Response, next) => {
    try {
      const parsed = registerDeviceSchema.parse(req.body);
      const prisma = getPrismaClient();

      const deviceSecret = generateOpaqueToken(32);
      const device = await prisma.device.create({
        data: {
          facilityId: parsed.facilityId,
          deviceCode: parsed.deviceCode,
          name: parsed.name,
          deviceType: parsed.deviceType,
          publicKeyOrHash: hashSha256(deviceSecret),
          status: 'ACTIVE',
          approvedById: req.auth!.userId,
        },
      });

      await writeAuditLog(prisma, {
        actorUserId: req.auth!.userId,
        deviceId: req.auth!.deviceId,
        action: 'DEVICE_PROVISIONED_ACTIVE',
        entityType: 'DEVICE',
        entityId: device.id,
        ipAddress: req.ip,
        afterState: { deviceCode: device.deviceCode },
      });

      res.status(201).json({
        device: {
          id: device.id,
          deviceCode: device.deviceCode,
          name: device.name,
          status: device.status,
        },
        deviceSecret,
      });
    } catch (err) {
      next(err);
    }
  }
);

devicesRouter.patch(
  '/:id/status',
  requireDevice,
  requireAuth,
  requirePermission(PERMISSIONS.DEVICE_MANAGE),
  async (req: Request, res: Response, next) => {
    try {
      const status = req.body?.status as string | undefined;
      const facilityId = req.body?.facilityId as string | undefined;

      if (status && !['ACTIVE', 'SUSPENDED', 'REVOKED'].includes(status)) {
        throw new AppError(400, 'INVALID_STATUS', 'Status must be ACTIVE, SUSPENDED, or REVOKED.');
      }
      if (!status && !facilityId) {
        throw new AppError(400, 'NO_CHANGES', 'Provide status or facilityId to update.');
      }

      const prisma = getPrismaClient();
      const targetId = paramStr(req, 'id');
      const updated = await prisma.$transaction(async (tx) => {
        const dev = await tx.device.update({
          where: { id: targetId },
          data: {
            status: status as 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | undefined,
            facilityId: facilityId ?? undefined,
            approvedById: status === 'ACTIVE' ? req.auth!.userId : undefined,
          },
          include: {
            facility: { select: { id: true, code: true, name: true } },
          },
        });
        if (status && status !== 'ACTIVE') {
          await tx.userSession.updateMany({
            where: { deviceId: targetId, revokedAt: null },
            data: { revokedAt: new Date(), revokedReason: `DEVICE_${status}` },
          });
        }
        await writeAuditLog(tx, {
          actorUserId: req.auth!.userId,
          deviceId: req.auth!.deviceId,
          action: status ? `DEVICE_STATUS_${status}` : 'DEVICE_FACILITY_ASSIGNED',
          entityType: 'DEVICE',
          entityId: targetId,
          ipAddress: req.ip,
          afterState: { status, facilityId },
        });
        return dev;
      });

      res.json({
        device: {
          id: updated.id,
          deviceCode: updated.deviceCode,
          status: updated.status,
          facilityId: updated.facilityId,
          facility: updated.facility,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

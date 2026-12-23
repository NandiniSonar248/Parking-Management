import { Router, type Request, type Response } from 'express';
import argon2 from 'argon2';
import { z } from 'zod';
import { getPrismaClient } from '@parking/database';
import { PERMISSIONS, ROLE_NAMES } from '@parking/shared';
import { requireAuth, requireDevice, requirePermission } from '../../middleware/auth.js';
import { writeAuditLog } from '../../security/audit.js';
import { AppError, paramStr } from '../../middleware/errorHandler.js';

export const usersRouter = Router();

usersRouter.use(requireDevice, requireAuth);

const createUserSchema = z.object({
  username: z.string().trim().min(3).max(64),
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().email().optional(),
  password: z.string().min(10).max(128),
  roleName: z.enum(ROLE_NAMES),
  facilityId: z.string().uuid().nullable().optional(),
});

const assignUserSchema = z.object({
  facilityId: z.string().uuid().nullable().optional(),
  roleName: z.enum(ROLE_NAMES).optional(),
});

usersRouter.get('/', requirePermission(PERMISSIONS.USER_MANAGE), async (_req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const users = await prisma.user.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        username: true,
        fullName: true,
        email: true,
        isActive: true,
        facilityId: true,
        facility: { select: { id: true, code: true, name: true } },
        lastLoginAt: true,
        createdAt: true,
        role: { select: { name: true } },
      },
    });
    res.json({ users });
  } catch (err) {
    next(err);
  }
});

usersRouter.post('/', requirePermission(PERMISSIONS.USER_MANAGE), async (req: Request, res: Response, next) => {
  try {
    const parsed = createUserSchema.parse(req.body);
    const prisma = getPrismaClient();

    const role = await prisma.role.findUnique({ where: { name: parsed.roleName } });
    if (!role) {
      throw new AppError(400, 'ROLE_NOT_FOUND', `Role ${parsed.roleName} not found.`);
    }

    const passwordHash = await argon2.hash(parsed.password, {
      type: argon2.argon2id,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 1,
    });

    const assignedFacilityId =
      parsed.facilityId === undefined
        ? req.auth!.facilityId
        : parsed.facilityId;

    if (assignedFacilityId) {
      const facilityExists = await prisma.parkingFacility.findUnique({ where: { id: assignedFacilityId } });
      if (!facilityExists) {
        throw new AppError(404, 'FACILITY_NOT_FOUND', 'Assigned basement facility not found.');
      }
    }

    const user = await prisma.user.create({
      data: {
        username: parsed.username,
        fullName: parsed.fullName,
        email: parsed.email ?? null,
        passwordHash,
        roleId: role.id,
        facilityId: assignedFacilityId,
      },
      select: {
        id: true,
        username: true,
        fullName: true,
        email: true,
        isActive: true,
        facilityId: true,
        facility: { select: { id: true, code: true, name: true } },
        role: { select: { name: true } },
      },
    });

    await writeAuditLog(prisma, {
      actorUserId: req.auth!.userId,
      deviceId: req.auth!.deviceId,
      action: 'USER_CREATED',
      entityType: 'USER',
      entityId: user.id,
      ipAddress: req.ip,
      afterState: { username: user.username, role: parsed.roleName, facilityId: assignedFacilityId },
    });

    res.status(201).json({ user });
  } catch (err) {
    next(err);
  }
});

usersRouter.patch('/:id/assignment', requirePermission(PERMISSIONS.USER_MANAGE), async (req: Request, res: Response, next) => {
  try {
    const parsed = assignUserSchema.parse(req.body);
    const targetId = paramStr(req, 'id');
    const prisma = getPrismaClient();

    let roleId: string | undefined;
    if (parsed.roleName) {
      const role = await prisma.role.findUnique({ where: { name: parsed.roleName } });
      if (!role) {
        throw new AppError(400, 'ROLE_NOT_FOUND', `Role ${parsed.roleName} not found.`);
      }
      roleId = role.id;
    }

    if (parsed.facilityId) {
      const facilityExists = await prisma.parkingFacility.findUnique({ where: { id: parsed.facilityId } });
      if (!facilityExists) {
        throw new AppError(404, 'FACILITY_NOT_FOUND', 'Target basement facility not found.');
      }
    }

    const updated = await prisma.$transaction(async (tx) => {
      const nextUser = await tx.user.update({
        where: { id: targetId },
        data: {
          facilityId: parsed.facilityId !== undefined ? parsed.facilityId : undefined,
          roleId,
        },
        select: {
          id: true,
          username: true,
          fullName: true,
          isActive: true,
          facilityId: true,
          facility: { select: { id: true, code: true, name: true } },
          role: { select: { name: true } },
        },
      });

      // Revoke existing sessions so new facility/role claims take effect immediately on next auth
      await tx.userSession.updateMany({
        where: { userId: targetId, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'ASSIGNMENT_CHANGED' },
      });

      await writeAuditLog(tx, {
        actorUserId: req.auth!.userId,
        deviceId: req.auth!.deviceId,
        action: 'USER_ASSIGNMENT_UPDATED',
        entityType: 'USER',
        entityId: targetId,
        ipAddress: req.ip,
        afterState: parsed,
      });

      return nextUser;
    });

    res.json({ user: updated });
  } catch (err) {
    next(err);
  }
});

usersRouter.patch('/:id/password', requirePermission(PERMISSIONS.USER_MANAGE), async (req: Request, res: Response, next) => {
  try {
    const newPassword = z.string().min(10).max(128).parse(req.body?.password);
    const targetId = paramStr(req, 'id');
    const prisma = getPrismaClient();

    const passwordHash = await argon2.hash(newPassword, {
      type: argon2.argon2id,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 1,
    });

    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: targetId },
        data: { passwordHash },
      });
      await tx.userSession.updateMany({
        where: { userId: targetId, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'ADMIN_PASSWORD_RESET' },
      });
      await writeAuditLog(tx, {
        actorUserId: req.auth!.userId,
        deviceId: req.auth!.deviceId,
        action: 'USER_PASSWORD_RESET',
        entityType: 'USER',
        entityId: targetId,
        ipAddress: req.ip,
      });
    });

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

usersRouter.patch('/:id/status', requirePermission(PERMISSIONS.USER_MANAGE), async (req: Request, res: Response, next) => {
  try {
    const isActive = z.boolean().parse(req.body?.isActive);
    const targetId = paramStr(req, 'id');
    const prisma = getPrismaClient();

    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: targetId },
        data: { isActive },
      });
      if (!isActive) {
        await tx.userSession.updateMany({
          where: { userId: targetId, revokedAt: null },
          data: { revokedAt: new Date(), revokedReason: 'USER_DEACTIVATED' },
        });
      }
      await writeAuditLog(tx, {
        actorUserId: req.auth!.userId,
        deviceId: req.auth!.deviceId,
        action: isActive ? 'USER_ACTIVATED' : 'USER_DEACTIVATED',
        entityType: 'USER',
        entityId: targetId,
        ipAddress: req.ip,
      });
    });

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

usersRouter.get('/audit-logs', requirePermission(PERMISSIONS.AUDIT_VIEW), async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50)));
    const logs = await prisma.auditLog.findMany({
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        actorUser: { select: { username: true, fullName: true } },
        device: { select: { deviceCode: true } },
      },
    });
    res.json({ logs });
  } catch (err) {
    next(err);
  }
});

usersRouter.get('/notifications', async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const notifications = await prisma.notification.findMany({
      where: {
        OR: [{ userId: req.auth!.userId }, { userId: null }],
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    res.json({ notifications });
  } catch (err) {
    next(err);
  }
});

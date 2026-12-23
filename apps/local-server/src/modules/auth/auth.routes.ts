import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import argon2 from 'argon2';
import { z } from 'zod';
import { getPrismaClient } from '@parking/database';
import { loginSchema, type RoleName } from '@parking/shared';
import { getEnv } from '../../config/env.js';
import { generateOpaqueToken, hashSha256, timingSafeEqualHex } from '../../security/crypto.js';
import { writeAuditLog } from '../../security/audit.js';
import { requireAuth, requireDevice, signAccessToken } from '../../middleware/auth.js';
import { AppError } from '../../middleware/errorHandler.js';

export const authRouter = Router();

const REFRESH_COOKIE_NAME = 'parking_refresh_token';

function setRefreshCookie(res: Response, token: string, ttlDays: number): void {
  const env = getEnv();
  const isSecure =
    env.CROSS_ORIGIN_COOKIES ||
    env.NODE_ENV === 'production' ||
    env.LOCAL_ORIGIN_URL.startsWith('https://');
  res.cookie(REFRESH_COOKIE_NAME, token, {
    httpOnly: true,
    secure: isSecure,
    sameSite: env.CROSS_ORIGIN_COOKIES ? 'none' : 'strict',
    path: '/api/v1/auth',
    maxAge: ttlDays * 24 * 60 * 60 * 1000,
  });
}

/**
 * POST /api/v1/auth/login
 * Authenticates user via Argon2id and binds/verifies the terminal device.
 * Super Admin logins auto-activate their terminal; staff terminals await Super Admin approval/assignment.
 */
authRouter.post('/login', async (req: Request, res: Response, next) => {
  try {
    const parsed = loginSchema.parse(req.body);
    const prisma = getPrismaClient();
    const env = getEnv();

    const headerDeviceCode = req.header('x-device-code')?.trim();
    const headerDeviceSecret = req.header('x-device-secret')?.trim();
    const deviceCode = headerDeviceCode || parsed.deviceCode;

    if (!deviceCode || !headerDeviceSecret) {
      throw new AppError(401, 'DEVICE_AUTH_REQUIRED', 'Terminal identity headers are required.');
    }

    const user = await prisma.user.findUnique({
      where: { username: parsed.username },
      include: {
        role: {
          include: {
            permissions: { include: { permission: true } },
          },
        },
      },
    });

    if (!user || !user.isActive) {
      await writeAuditLog(prisma, {
        action: 'AUTH_LOGIN_FAILED',
        entityType: 'USER',
        ipAddress: req.ip,
        afterState: { username: parsed.username, reason: 'USER_NOT_FOUND_OR_INACTIVE' },
      });
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid username or password.');
    }

    const validPassword = await argon2.verify(user.passwordHash, parsed.password);
    if (!validPassword) {
      await writeAuditLog(prisma, {
        actorUserId: user.id,
        action: 'AUTH_LOGIN_FAILED',
        entityType: 'USER',
        entityId: user.id,
        ipAddress: req.ip,
        afterState: { reason: 'BAD_PASSWORD' },
      });
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid username or password.');
    }

    const secretHash = hashSha256(headerDeviceSecret);
    let device = await prisma.device.findUnique({ where: { deviceCode } });

    if (!device) {
      const targetFacilityId =
        user.facilityId ??
        (await prisma.parkingFacility.findFirst({ orderBy: { createdAt: 'asc' } }))?.id;
      if (!targetFacilityId) {
        throw new AppError(400, 'NO_FACILITY', 'No parking facility configured yet.');
      }

      const isSuperAdmin = user.role.name === 'SUPER_ADMIN';
      device = await prisma.device.create({
        data: {
          facilityId: targetFacilityId,
          deviceCode,
          name: isSuperAdmin ? `Admin Terminal (${deviceCode})` : `Terminal (${deviceCode})`,
          deviceType: 'WORKSTATION',
          publicKeyOrHash: secretHash,
          status: isSuperAdmin ? 'ACTIVE' : 'PENDING_APPROVAL',
          approvedById: isSuperAdmin ? user.id : null,
        },
      });

      await writeAuditLog(prisma, {
        actorUserId: user.id,
        deviceId: device.id,
        action: isSuperAdmin ? 'DEVICE_AUTO_ACTIVATED_SUPERADMIN' : 'DEVICE_PENDING_SUPERADMIN_APPROVAL',
        entityType: 'DEVICE',
        entityId: device.id,
        ipAddress: req.ip,
        afterState: { deviceCode, status: device.status },
      });
    } else {
      if (!timingSafeEqualHex(secretHash, device.publicKeyOrHash)) {
        throw new AppError(403, 'INVALID_DEVICE_CREDENTIAL', 'Terminal credential mismatch.');
      }
      if (device.status === 'PENDING_APPROVAL' && user.role.name === 'SUPER_ADMIN') {
        device = await prisma.device.update({
          where: { id: device.id },
          data: { status: 'ACTIVE', approvedById: user.id },
        });
      }
    }

    if (device.status !== 'ACTIVE') {
      throw new AppError(
        403,
        'DEVICE_NOT_AUTHORIZED',
        `Terminal ${device.deviceCode} is ${device.status}. Ask Super Admin to approve and assign it in Admin.`
      );
    }

    const permissions = user.role.permissions.map((rp) => rp.permission.code);
    const refreshToken = generateOpaqueToken(48);
    const refreshTokenHash = hashSha256(refreshToken);
    const tokenFamily = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);

    await prisma.$transaction(async (tx) => {
      await tx.device.update({
        where: { id: device.id },
        data: { lastSeenAt: new Date() },
      });
      await tx.userSession.create({
        data: {
          userId: user.id,
          deviceId: device.id,
          tokenFamily,
          refreshTokenHash,
          expiresAt,
          ipAddress: req.ip ?? null,
          userAgent: req.header('user-agent') ?? null,
        },
      });
      await tx.user.update({
        where: { id: user.id },
        data: { lastLoginAt: new Date() },
      });
      await writeAuditLog(tx, {
        actorUserId: user.id,
        deviceId: device.id,
        action: 'AUTH_LOGIN_SUCCESS',
        entityType: 'USER',
        entityId: user.id,
        ipAddress: req.ip,
      });
    });

    const accessToken = signAccessToken({
      sub: user.id,
      username: user.username,
      fullName: user.fullName,
      role: user.role.name as RoleName,
      permissions,
      facilityId: user.facilityId ?? device.facilityId,
      deviceId: device.id,
      deviceCode: device.deviceCode,
    });

    setRefreshCookie(res, refreshToken, env.REFRESH_TOKEN_TTL_DAYS);
    res.json({
      accessToken,
      refreshToken,
      expiresInSeconds: env.JWT_ACCESS_TTL_SECONDS,
      offlineGraceHours: env.OFFLINE_GRACE_HOURS,
      user: {
        id: user.id,
        username: user.username,
        fullName: user.fullName,
        role: user.role.name,
        permissions,
        facilityId: user.facilityId ?? device.facilityId,
      },
      device: {
        id: device.id,
        deviceCode: device.deviceCode,
        facilityId: device.facilityId,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/auth/refresh
 * Implements strict refresh-token rotation + replay detection (revokes whole token family on reuse).
 */
authRouter.post('/refresh', requireDevice, async (req: Request, res: Response, next) => {
  try {
    const presentedToken =
      (req.cookies?.[REFRESH_COOKIE_NAME] as string | undefined) ||
      (typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : undefined);

    if (!presentedToken) {
      throw new AppError(401, 'REFRESH_TOKEN_MISSING', 'Refresh token is required.');
    }

    const prisma = getPrismaClient();
    const env = getEnv();
    const presentedHash = hashSha256(presentedToken);

    const existingSession = await prisma.userSession.findUnique({
      where: { refreshTokenHash: presentedHash },
      include: {
        user: {
          include: {
            role: {
              include: { permissions: { include: { permission: true } } },
            },
          },
        },
      },
    });

    if (!existingSession) {
      throw new AppError(401, 'INVALID_REFRESH_TOKEN', 'Refresh token not recognized.');
    }

    // Reuse detection: if token was already revoked/rotated, revoke entire tokenFamily!
    if (existingSession.revokedAt) {
      await prisma.$transaction(async (tx) => {
        await tx.userSession.updateMany({
          where: { tokenFamily: existingSession.tokenFamily, revokedAt: null },
          data: { revokedAt: new Date(), revokedReason: 'TOKEN_REUSE_DETECTED' },
        });
        await tx.notification.create({
          data: {
            severity: 'CRITICAL',
            category: 'SECURITY_ALERT',
            title: 'Refresh Token Reuse Detected',
            message: `Session family ${existingSession.tokenFamily} revoked for user ${existingSession.user.username}.`,
            userId: existingSession.userId,
          },
        });
        await writeAuditLog(tx, {
          actorUserId: existingSession.userId,
          deviceId: req.device?.id,
          action: 'AUTH_REFRESH_REUSE_DETECTED',
          entityType: 'USER_SESSION',
          entityId: existingSession.id,
          ipAddress: req.ip,
        });
      });
      res.clearCookie(REFRESH_COOKIE_NAME, { path: '/api/v1/auth' });
      throw new AppError(401, 'TOKEN_REUSE_REVOKED', 'Session revoked due to refresh token reuse.');
    }

    if (existingSession.expiresAt < new Date() || !existingSession.user.isActive) {
      throw new AppError(401, 'REFRESH_TOKEN_EXPIRED', 'Session expired or user inactive.');
    }

    if (existingSession.deviceId !== req.device!.id) {
      throw new AppError(403, 'DEVICE_MISMATCH', 'Refresh token belongs to another device.');
    }

    const newRefreshToken = generateOpaqueToken(48);
    const newRefreshHash = hashSha256(newRefreshToken);
    const newExpiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);

    await prisma.$transaction(async (tx) => {
      await tx.userSession.update({
        where: { id: existingSession.id },
        data: { revokedAt: new Date(), revokedReason: 'ROTATED' },
      });
      await tx.userSession.create({
        data: {
          userId: existingSession.userId,
          deviceId: existingSession.deviceId,
          tokenFamily: existingSession.tokenFamily,
          refreshTokenHash: newRefreshHash,
          expiresAt: newExpiresAt,
          ipAddress: req.ip ?? null,
          userAgent: req.header('user-agent') ?? null,
        },
      });
    });

    const permissions = existingSession.user.role.permissions.map((rp) => rp.permission.code);
    const accessToken = signAccessToken({
      sub: existingSession.user.id,
      username: existingSession.user.username,
      fullName: existingSession.user.fullName,
      role: existingSession.user.role.name as RoleName,
      permissions,
      facilityId: existingSession.user.facilityId ?? req.device!.facilityId,
      deviceId: req.device!.id,
      deviceCode: req.device!.deviceCode,
    });

    setRefreshCookie(res, newRefreshToken, env.REFRESH_TOKEN_TTL_DAYS);
    res.json({
      accessToken,
      refreshToken: newRefreshToken,
      expiresInSeconds: env.JWT_ACCESS_TTL_SECONDS,
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/logout', requireDevice, requireAuth, async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const presentedToken =
      (req.cookies?.[REFRESH_COOKIE_NAME] as string | undefined) ||
      (typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : undefined);

    if (presentedToken) {
      const hash = hashSha256(presentedToken);
      await prisma.userSession.updateMany({
        where: { refreshTokenHash: hash, userId: req.auth!.userId, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'USER_LOGOUT' },
      });
    } else {
      await prisma.userSession.updateMany({
        where: { userId: req.auth!.userId, deviceId: req.auth!.deviceId, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'USER_LOGOUT_DEVICE' },
      });
    }

    await writeAuditLog(prisma, {
      actorUserId: req.auth!.userId,
      deviceId: req.auth!.deviceId,
      action: 'AUTH_LOGOUT',
      entityType: 'USER',
      entityId: req.auth!.userId,
      ipAddress: req.ip,
    });

    res.clearCookie(REFRESH_COOKIE_NAME, { path: '/api/v1/auth' });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

authRouter.get('/me', requireDevice, requireAuth, async (req: Request, res: Response) => {
  res.json({ user: req.auth, device: req.device });
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(8).max(128),
  newPassword: z.string().min(10).max(128),
});

authRouter.post('/change-password', requireDevice, requireAuth, async (req: Request, res: Response, next) => {
  try {
    const parsed = changePasswordSchema.parse(req.body);
    if (parsed.currentPassword === parsed.newPassword) {
      throw new AppError(400, 'PASSWORD_REUSE', 'New password must differ from current password.');
    }

    const prisma = getPrismaClient();
    const user = await prisma.user.findUnique({ where: { id: req.auth!.userId } });
    if (!user || !user.isActive) {
      throw new AppError(404, 'USER_NOT_FOUND', 'Active user not found.');
    }

    const valid = await argon2.verify(user.passwordHash, parsed.currentPassword);
    if (!valid) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect.');
    }

    const newHash = await argon2.hash(parsed.newPassword, {
      type: argon2.argon2id,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 1,
    });

    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: { passwordHash: newHash },
      });
      await tx.userSession.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'PASSWORD_CHANGED' },
      });
      await writeAuditLog(tx, {
        actorUserId: req.auth!.userId,
        deviceId: req.auth!.deviceId,
        action: 'AUTH_PASSWORD_CHANGED',
        entityType: 'USER',
        entityId: user.id,
        ipAddress: req.ip,
      });
    });

    res.clearCookie(REFRESH_COOKIE_NAME, { path: '/api/v1/auth' });
    res.json({ ok: true, message: 'Password updated and active sessions revoked.' });
  } catch (err) {
    next(err);
  }
});

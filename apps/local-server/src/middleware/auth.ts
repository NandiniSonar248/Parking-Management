import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { getPrismaClient } from '@parking/database';
import { hasPermission, type PermissionCode, type RoleName } from '@parking/shared';
import { getEnv } from '../config/env.js';
import { hashSha256, timingSafeEqualHex } from '../security/crypto.js';
import { writeAuditLog } from '../security/audit.js';

export interface AuthContext {
  userId: string;
  username: string;
  fullName: string;
  role: RoleName;
  permissions: string[];
  facilityId: string | null;
  deviceId: string;
  deviceCode: string;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
      device?: {
        id: string;
        deviceCode: string;
        facilityId: string;
      };
    }
  }
}

export interface AccessTokenClaims {
  sub: string;
  username: string;
  fullName: string;
  role: RoleName;
  permissions: string[];
  facilityId: string | null;
  deviceId: string;
  deviceCode: string;
}

export function signAccessToken(claims: AccessTokenClaims): string {
  const env = getEnv();
  return jwt.sign(claims, env.JWT_ACCESS_SECRET, {
    expiresIn: env.JWT_ACCESS_TTL_SECONDS,
    issuer: 'parking-local-server',
    audience: 'parking-clients',
  });
}

export function verifyAccessToken(token: string): AccessTokenClaims {
  const env = getEnv();
  return jwt.verify(token, env.JWT_ACCESS_SECRET, {
    issuer: 'parking-local-server',
    audience: 'parking-clients',
  }) as AccessTokenClaims;
}

/**
 * Verifies device identity headers (`x-device-code` + `x-device-secret`) against the authorized Device table.
 * Untrusted LAN devices without an ACTIVE registered device credential are rejected.
 */
export async function requireDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const deviceCode = req.header('x-device-code')?.trim();
    const deviceSecret = req.header('x-device-secret')?.trim();

    if (!deviceCode || !deviceSecret) {
      res.status(401).json({
        error: 'DEVICE_AUTH_REQUIRED',
        message: 'Authorized device headers (x-device-code, x-device-secret) are required.',
      });
      return;
    }

    const prisma = getPrismaClient();
    const device = await prisma.device.findUnique({ where: { deviceCode } });

    if (!device || device.status !== 'ACTIVE') {
      await writeAuditLog(prisma, {
        action: 'DEVICE_AUTH_REJECTED',
        entityType: 'DEVICE',
        entityId: device?.id ?? null,
        ipAddress: req.ip,
        afterState: { deviceCode, status: device?.status ?? 'UNKNOWN' },
      });
      res.status(403).json({
        error: 'DEVICE_NOT_AUTHORIZED',
        message: 'Device is unregistered, pending approval, suspended, or revoked.',
      });
      return;
    }

    const candidateHash = hashSha256(deviceSecret);
    if (!timingSafeEqualHex(candidateHash, device.publicKeyOrHash)) {
      await writeAuditLog(prisma, {
        deviceId: device.id,
        action: 'DEVICE_SECRET_MISMATCH',
        entityType: 'DEVICE',
        entityId: device.id,
        ipAddress: req.ip,
      });
      res.status(403).json({
        error: 'INVALID_DEVICE_CREDENTIAL',
        message: 'Invalid device credential.',
      });
      return;
    }

    await prisma.device.update({
      where: { id: device.id },
      data: { lastSeenAt: new Date() },
    });

    req.device = {
      id: device.id,
      deviceCode: device.deviceCode,
      facilityId: device.facilityId,
    };
    next();
  } catch (err) {
    next(err);
  }
}

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const header = req.header('authorization');
    if (!header || !header.startsWith('Bearer ')) {
      res.status(401).json({ error: 'AUTH_REQUIRED', message: 'Bearer access token required.' });
      return;
    }

    const token = header.slice('Bearer '.length).trim();
    const claims = verifyAccessToken(token);

    if (req.device && claims.deviceId !== req.device.id) {
      res.status(403).json({
        error: 'DEVICE_TOKEN_MISMATCH',
        message: 'Access token does not belong to the presenting device.',
      });
      return;
    }

    req.auth = {
      userId: claims.sub,
      username: claims.username,
      fullName: claims.fullName,
      role: claims.role,
      permissions: claims.permissions,
      facilityId: claims.facilityId,
      deviceId: claims.deviceId,
      deviceCode: claims.deviceCode,
    };
    next();
  } catch {
    res.status(401).json({ error: 'INVALID_OR_EXPIRED_TOKEN', message: 'Access token is invalid or expired.' });
  }
}

export function requirePermission(permission: PermissionCode) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.auth) {
      res.status(401).json({ error: 'AUTH_REQUIRED', message: 'Authentication required.' });
      return;
    }
    if (!hasPermission(req.auth.role, permission, req.auth.permissions)) {
      res.status(403).json({
        error: 'FORBIDDEN',
        message: `Missing required permission: ${permission}`,
      });
      return;
    }
    next();
  };
}

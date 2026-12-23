import type http from 'node:http';
import { Server as SocketIOServer } from 'socket.io';
import { getPrismaClient } from '@parking/database';
import { getEnv } from '../config/env.js';
import { verifyAccessToken } from '../middleware/auth.js';
import { hashSha256, timingSafeEqualHex } from '../security/crypto.js';

let ioInstance: SocketIOServer | null = null;

export function initSocketIO(httpServer: http.Server): SocketIOServer {
  const env = getEnv();
  const allowedOrigins = env.CORS_ALLOWED_ORIGINS.split(',').map((o) => o.trim().replace(/\/+$/, ''));

  const io = new SocketIOServer(httpServer, {
    ...(env.X_ZOHO_CATALYST_LISTEN_PORT
      ? {}
      : {
          cors: {
            origin: allowedOrigins,
            credentials: true,
          },
        }),
    transports: ['websocket', 'polling'],
  });

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token as string | undefined;
      const deviceCode = socket.handshake.auth?.deviceCode as string | undefined;
      const deviceSecret = socket.handshake.auth?.deviceSecret as string | undefined;

      if (!token || !deviceCode || !deviceSecret) {
        return next(new Error('Unauthorized socket handshake'));
      }

      const claims = verifyAccessToken(token);
      const prisma = getPrismaClient();
      const device = await prisma.device.findUnique({ where: { deviceCode } });

      if (!device || device.status !== 'ACTIVE' || device.id !== claims.deviceId) {
        return next(new Error('Device unauthorized'));
      }

      if (!timingSafeEqualHex(hashSha256(deviceSecret), device.publicKeyOrHash)) {
        return next(new Error('Invalid device credential'));
      }

      socket.data.auth = claims;
      socket.data.facilityId = claims.facilityId ?? device.facilityId;
      next();
    } catch {
      next(new Error('Socket authentication failed'));
    }
  });

  io.on('connection', (socket) => {
    const facilityId = socket.data.facilityId as string | undefined;
    if (facilityId) {
      void socket.join(`facility:${facilityId}`);
    }
  });

  ioInstance = io;
  return io;
}

export function emitFacilityEvent(facilityId: string, event: string, payload: unknown): void {
  if (!ioInstance) return;
  ioInstance.to(`facility:${facilityId}`).emit(event, payload);
}

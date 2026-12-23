import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { getEnv } from './config/env.js';
import { errorHandler } from './middleware/errorHandler.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { devicesRouter } from './modules/devices/devices.routes.js';
import { usersRouter } from './modules/users/users.routes.js';
import { facilitiesRouter } from './modules/facilities/facilities.routes.js';
import { vehiclesRouter } from './modules/vehicles/vehicles.routes.js';
import { sessionsRouter } from './modules/sessions/sessions.routes.js';
import { qrRouter } from './modules/qr/qr.routes.js';
import { paymentsRouter } from './modules/payments/payments.routes.js';
import { filesRouter } from './modules/files/files.routes.js';
import { syncRouter } from './modules/sync/sync.routes.js';
import { chatRouter } from './modules/chat/chat.routes.js';
import { opsRouter } from './modules/ops/ops.routes.js';

export function createLocalApp() {
  const env = getEnv();
  const app = express();
  const allowedOrigins = env.CORS_ALLOWED_ORIGINS.split(',').map((s) => s.trim().replace(/\/+$/, ''));

  app.set('trust proxy', 1);

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' }, // Allow authenticated LAN previews
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:', 'blob:'],
          mediaSrc: ["'self'", 'blob:'],
          connectSrc: ["'self'", ...allowedOrigins, 'ws:', 'wss:'],
        },
      },
    })
  );

  // Zoho Catalyst's ZGS gateway injects Access-Control-Allow-Origin from Authorized Domains.
  // Skip Express CORS middleware on Catalyst AppSail to avoid duplicate header values.
  if (!env.X_ZOHO_CATALYST_LISTEN_PORT) {
    const corsOptions: cors.CorsOptions = {
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin)) {
          callback(null, true);
        } else {
          callback(new Error(`Origin ${origin} blocked by CORS policy`));
        }
      },
      methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'x-device-code', 'x-device-secret'],
      credentials: true,
      optionsSuccessStatus: 204,
    };

    app.use(cors(corsOptions));
    app.options('*', cors(corsOptions));
  }

  app.use(
    rateLimit({
      windowMs: 60 * 1000,
      max: 300,
      standardHeaders: true,
      legacyHeaders: false,
    })
  );

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    message: { error: 'RATE_LIMITED', message: 'Too many authentication attempts. Try again later.' },
  });

  app.use(cookieParser());
  app.use(express.json({ limit: '5mb' }));

  app.use('/api/v1', opsRouter);
  app.use('/api/v1/auth', authLimiter, authRouter);
  app.use('/api/v1/devices', devicesRouter);
  app.use('/api/v1/users', usersRouter);
  app.use('/api/v1/facilities', facilitiesRouter);
  app.use('/api/v1/vehicles', vehiclesRouter);
  app.use('/api/v1/sessions', sessionsRouter);
  app.use('/api/v1/qr', qrRouter);
  app.use('/api/v1/payments', paymentsRouter);
  app.use('/api/v1/files', filesRouter);
  app.use('/api/v1/sync', syncRouter);
  app.use('/api/v1/chat', chatRouter);

  app.use(errorHandler);
  return app;
}

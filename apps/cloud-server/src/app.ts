import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { createPrismaClient, type Prisma, type PrismaClient } from '@parking/database';
import { getCloudEnv } from './config/env.js';

let cloudPrisma: PrismaClient | null = null;

export function getCloudPrisma(): PrismaClient {
  if (!cloudPrisma) {
    const env = getCloudEnv();
    cloudPrisma = createPrismaClient(env.CLOUD_DATABASE_URL);
  }
  return cloudPrisma;
}

function requireFacilityApiKey(req: Request, res: Response, next: NextFunction): void {
  const env = getCloudEnv();
  const provided = req.header('x-facility-api-key') ?? '';
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(env.CLOUD_FACILITY_API_KEY, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.status(401).json({ error: 'UNAUTHORIZED_FACILITY', message: 'Invalid facility sync API key.' });
    return;
  }
  next();
}

const ingestSchema = z.object({
  facilityId: z.string().uuid(),
  facilityCode: z.string().min(1),
  batchId: z.string().uuid(),
  operations: z.array(
    z.object({
      id: z.string().uuid(),
      idempotencyKey: z.string().uuid(),
      entityType: z.string(),
      entityId: z.string().uuid(),
      operationType: z.string(),
      deviceId: z.string().uuid().nullable().optional(),
      sequenceNumber: z.string(),
      payloadVersion: z.number().int(),
      payload: z.record(z.unknown()),
      createdAt: z.string().datetime(),
    })
  ),
});

export function createCloudApp() {
  const app = express();
  app.use(helmet());
  app.use(cors());
  app.use(rateLimit({ windowMs: 60_000, max: 300 }));
  app.use(express.json({ limit: '10mb' }));

  app.get('/api/v1/health', async (_req: Request, res: Response) => {
    try {
      await getCloudPrisma().$queryRaw`SELECT 1`;
      res.json({ status: 'HEALTHY', server: 'parking-cloud-server', timestamp: new Date().toISOString() });
    } catch (err) {
      res.status(503).json({ status: 'DEGRADED', error: (err as Error).message });
    }
  });

  app.post('/api/v1/cloud-sync/ingest', requireFacilityApiKey, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = ingestSchema.parse(req.body);
      const prisma = getCloudPrisma();
      const ackedIds: string[] = [];

      for (const op of parsed.operations) {
        const existing = await prisma.syncOperation.findUnique({
          where: { idempotencyKey: op.idempotencyKey },
        });
        if (existing) {
          ackedIds.push(op.id);
          continue;
        }

        await prisma.syncOperation.create({
          data: {
            id: op.id,
            idempotencyKey: op.idempotencyKey,
            entityType: op.entityType as Prisma.SyncOperationCreateInput['entityType'],
            entityId: op.entityId,
            operationType: op.operationType as Prisma.SyncOperationCreateInput['operationType'],
            payloadVersion: op.payloadVersion,
            payload: op.payload as Prisma.InputJsonValue,
            syncStatus: 'SYNCED',
          },
        });
        ackedIds.push(op.id);
      }

      const facility = await prisma.parkingFacility.findUnique({ where: { id: parsed.facilityId } });
      if (facility) {
        const existingCp = await prisma.syncCheckpoint.findFirst({
          where: { facilityId: parsed.facilityId, deviceId: null, direction: 'CLOUD_INGEST' },
        });
        if (existingCp) {
          await prisma.syncCheckpoint.update({
            where: { id: existingCp.id },
            data: { lastSyncedAt: new Date(), lastBatchId: parsed.batchId },
          });
        } else {
          await prisma.syncCheckpoint.create({
            data: {
              facilityId: parsed.facilityId,
              deviceId: null,
              direction: 'CLOUD_INGEST',
              lastSyncedAt: new Date(),
              lastBatchId: parsed.batchId,
            },
          });
        }
      }

      res.json({
        ackedIds,
        batchId: parsed.batchId,
        ingestedAt: new Date().toISOString(),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post(
    '/api/v1/cloud-sync/files',
    requireFacilityApiKey,
    express.raw({ type: 'application/octet-stream', limit: '250mb' }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const env = getCloudEnv();
        const fileId = req.header('x-file-id') ?? crypto.randomUUID();
        const objectKey = req.header('x-object-key') ?? `cloud/${fileId}`;
        const expectedSha = (req.header('x-sha256') ?? '').toLowerCase();
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body);

        const actualSha = crypto.createHash('sha256').update(body).digest('hex');
        if (expectedSha && actualSha !== expectedSha) {
          res.status(422).json({ error: 'CHECKSUM_MISMATCH', message: 'Cloud file checksum verification failed.' });
          return;
        }

        const safeKey = path.posix.normalize(objectKey).replace(/^(\.\.(\/|\\|$))+/, '');
        const base = path.resolve(env.CLOUD_STORAGE_PATH);
        const target = path.resolve(base, safeKey);
        if (!target.startsWith(base)) {
          res.status(400).json({ error: 'INVALID_KEY' });
          return;
        }
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, body);

        res.status(201).json({ fileId, objectKey: safeKey, sha256: actualSha, stored: true });
      } catch (err) {
        next(err);
      }
    }
  );

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('Cloud server error:', err);
    res.status(500).json({ error: 'CLOUD_INTERNAL_ERROR', message: 'Unexpected cloud error.' });
  });

  return app;
}

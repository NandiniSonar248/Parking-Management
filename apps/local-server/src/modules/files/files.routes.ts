import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import express, { Router, type Request, type Response } from 'express';
import { fileTypeFromBuffer } from 'file-type';
import { getPrismaClient } from '@parking/database';
import {
  ALLOWED_FILE_EXTENSIONS,
  ALLOWED_MIME_TYPES,
  PERMISSIONS,
  fileUploadInitSchema,
} from '@parking/shared';
import { getEnv } from '../../config/env.js';
import { requireAuth, requireDevice, requirePermission } from '../../middleware/auth.js';
import { getObjectStorage } from '../../storage/objectStorage.js';
import { writeAuditLog } from '../../security/audit.js';
import { AppError, paramStr } from '../../middleware/errorHandler.js';

export const filesRouter = Router();
filesRouter.use(requireDevice, requireAuth);

const TEXT_MIME_TYPES = new Set(['text/plain', 'text/csv', 'application/json']);

function getSafeExtension(filename: string): string {
  return path.extname(filename).replace('.', '').toLowerCase();
}

function stagingDirFor(fileId: string): string {
  const env = getEnv();
  return path.resolve(env.LOCAL_STORAGE_PATH, '_chunks', fileId);
}

filesRouter.get('/', requirePermission(PERMISSIONS.FILE_VIEW), async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const vehicleId = typeof req.query.vehicleId === 'string' ? req.query.vehicleId : undefined;
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;

    const files = await prisma.fileMetadata.findMany({
      where: {
        deletedAt: null,
        vehicleId: vehicleId ?? undefined,
        sessionId: sessionId ?? undefined,
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    res.json({
      items: files.map((f) => ({
        ...f,
        sizeBytes: Number(f.sizeBytes),
      })),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Step 1 of resumable upload: Validate metadata, extension, MIME, size cap, create FileMetadata row.
 */
filesRouter.post('/init', requirePermission(PERMISSIONS.FILE_UPLOAD), async (req: Request, res: Response, next) => {
  try {
    const parsed = fileUploadInitSchema.parse(req.body);
    const env = getEnv();
    const maxBytes = env.MAX_FILE_SIZE_MB * 1024 * 1024;

    if (parsed.sizeBytes > maxBytes) {
      throw new AppError(413, 'FILE_TOO_LARGE', `File exceeds maximum allowed size (${env.MAX_FILE_SIZE_MB} MB).`);
    }

    const ext = getSafeExtension(parsed.originalName);
    if (!ALLOWED_FILE_EXTENSIONS.includes(ext as (typeof ALLOWED_FILE_EXTENSIONS)[number])) {
      throw new AppError(400, 'UNSUPPORTED_EXTENSION', `Extension .${ext} is not permitted.`);
    }

    const prisma = getPrismaClient();
    const fileId = parsed.fileId ?? crypto.randomUUID();
    const storedFileName = `${fileId}.${ext}`;
    const objectKey = `uploads/${new Date().toISOString().slice(0, 10)}/${storedFileName}`;

    const existing = await prisma.fileMetadata.findUnique({ where: { id: fileId } });
    if (existing) {
      res.json({
        file: { ...existing, sizeBytes: Number(existing.sizeBytes) },
        resumed: true,
      });
      return;
    }

    await fsp.mkdir(stagingDirFor(fileId), { recursive: true });

    const created = await prisma.fileMetadata.create({
      data: {
        id: fileId,
        originalName: path.basename(parsed.originalName),
        storedFileName,
        mimeType: parsed.mimeType,
        detectedMimeType: parsed.mimeType,
        extension: ext,
        sizeBytes: BigInt(parsed.sizeBytes),
        sha256Checksum: parsed.sha256Checksum.toLowerCase(),
        bucketName: env.S3_BUCKET,
        objectKey,
        uploadStatus: 'UPLOADING_LOCAL',
        uploadedChunks: 0,
        totalChunks: parsed.totalChunks,
        vehicleId: parsed.vehicleId ?? null,
        sessionId: parsed.sessionId ?? null,
        uploadedByUserId: req.auth!.userId,
        originDeviceId: req.auth!.deviceId,
        syncStatus: 'PENDING',
      },
    });

    res.status(201).json({
      file: { ...created, sizeBytes: Number(created.sizeBytes) },
      resumed: false,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Step 2: Upload individual chunk (raw binary body) with chunk index query param.
 */
filesRouter.put(
  '/:id/chunk/:index',
  requirePermission(PERMISSIONS.FILE_UPLOAD),
  express.raw({ type: 'application/octet-stream', limit: '25mb' }),
  async (req: Request, res: Response, next) => {
    try {
      const fileId = paramStr(req, 'id');
      const chunkIndex = Number(req.params.index);
      if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
        throw new AppError(400, 'INVALID_CHUNK_INDEX', 'Chunk index must be a non-negative integer.');
      }

      const prisma = getPrismaClient();
      const meta = await prisma.fileMetadata.findUnique({ where: { id: fileId } });
      if (!meta || meta.deletedAt) {
        throw new AppError(404, 'FILE_NOT_FOUND', 'File upload session not found.');
      }
      if (chunkIndex >= meta.totalChunks) {
        throw new AppError(400, 'CHUNK_OUT_OF_RANGE', 'Chunk index exceeds totalChunks.');
      }

      const chunkBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body);
      const dir = stagingDirFor(fileId);
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, `part-${String(chunkIndex).padStart(6, '0')}`), chunkBuf);

      const parts = await fsp.readdir(dir);
      const updated = await prisma.fileMetadata.update({
        where: { id: fileId },
        data: { uploadedChunks: parts.length },
      });

      res.json({
        fileId,
        chunkIndex,
        uploadedChunks: updated.uploadedChunks,
        totalChunks: updated.totalChunks,
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * Step 3: Assemble chunks, verify SHA-256 checksum + magic-bytes content type, store in ObjectStorage.
 */
filesRouter.post('/:id/complete', requirePermission(PERMISSIONS.FILE_UPLOAD), async (req: Request, res: Response, next) => {
  try {
    const fileId = paramStr(req, 'id');
    const prisma = getPrismaClient();
    const meta = await prisma.fileMetadata.findUnique({ where: { id: fileId } });

    if (!meta || meta.deletedAt) {
      throw new AppError(404, 'FILE_NOT_FOUND', 'File record not found.');
    }

    const dir = stagingDirFor(fileId);
    const buffers: Buffer[] = [];
    for (let i = 0; i < meta.totalChunks; i++) {
      const partPath = path.join(dir, `part-${String(i).padStart(6, '0')}`);
      try {
        buffers.push(await fsp.readFile(partPath));
      } catch {
        throw new AppError(400, 'MISSING_CHUNK', `Missing chunk ${i} of ${meta.totalChunks}.`);
      }
    }

    const assembled = Buffer.concat(buffers);

    // 1. Verify byte size & SHA-256 checksum to detect corruption
    if (assembled.byteLength !== Number(meta.sizeBytes)) {
      await prisma.fileMetadata.update({
        where: { id: fileId },
        data: { uploadStatus: 'CORRUPTED' },
      });
      throw new AppError(400, 'FILE_SIZE_MISMATCH', 'Assembled file size does not match declared size.');
    }

    const actualHash = crypto.createHash('sha256').update(assembled).digest('hex');
    if (actualHash !== meta.sha256Checksum) {
      await prisma.fileMetadata.update({
        where: { id: fileId },
        data: { uploadStatus: 'CORRUPTED' },
      });
      throw new AppError(422, 'CHECKSUM_CORRUPTION_DETECTED', 'SHA-256 checksum verification failed.');
    }

    // 2. Verify actual file magic bytes (prevent spoofed extensions like .exe renamed to .png)
    let detectedMime = meta.mimeType;
    if (!TEXT_MIME_TYPES.has(meta.mimeType)) {
      const detected = await fileTypeFromBuffer(assembled);
      if (!detected || !ALLOWED_MIME_TYPES.includes(detected.mime as (typeof ALLOWED_MIME_TYPES)[number])) {
        await prisma.fileMetadata.update({
          where: { id: fileId },
          data: { uploadStatus: 'CORRUPTED' },
        });
        throw new AppError(
          415,
          'MAGIC_BYTE_MISMATCH',
          `File signature (${detected?.mime ?? 'unknown'}) does not match an approved file type.`
        );
      }
      // WebM audio and video share the same EBML container signature ('video/webm');
      // preserve declared 'audio/webm' so offline/online playback renders an audio player.
      if (meta.mimeType === 'audio/webm' && detected.mime === 'video/webm') {
        detectedMime = 'audio/webm';
      } else if (
        (meta.mimeType === 'audio/m4a' || meta.mimeType === 'audio/x-m4a') &&
        (detected.mime === 'audio/mp4' || detected.mime === 'video/mp4')
      ) {
        detectedMime = 'audio/mp4';
      } else {
        detectedMime = detected.mime;
      }
    } else {
      // Check text files do not contain null bytes
      if (assembled.includes(0)) {
        throw new AppError(415, 'INVALID_TEXT_CONTENT', 'Binary content detected in text file.');
      }
      if (meta.mimeType === 'application/json') {
        try {
          JSON.parse(assembled.toString('utf8'));
        } catch {
          throw new AppError(400, 'INVALID_JSON_FILE', 'Uploaded JSON file is malformed.');
        }
      }
    }

    // 3. Persist into ObjectStorage (Local filesystem or MinIO/S3)
    const storage = getObjectStorage();
    await storage.ensureReady();
    await storage.putObject(meta.bucketName, meta.objectKey, assembled, detectedMime);

    // Cleanup temporary chunks
    await fsp.rm(dir, { recursive: true, force: true });

    const finalized = await prisma.$transaction(async (tx) => {
      const updated = await tx.fileMetadata.update({
        where: { id: fileId },
        data: {
          detectedMimeType: detectedMime,
          uploadStatus: 'STORED_LOCAL',
          uploadedChunks: meta.totalChunks,
          syncStatus: 'PENDING',
        },
      });

      await tx.syncOperation.create({
        data: {
          idempotencyKey: crypto.randomUUID(),
          entityType: 'FILE_METADATA',
          entityId: updated.id,
          operationType: 'FILE_UPLOAD',
          deviceId: req.auth!.deviceId,
          payloadVersion: 1,
          payload: {
            fileId: updated.id,
            objectKey: updated.objectKey,
            bucketName: updated.bucketName,
            sha256Checksum: updated.sha256Checksum,
            sizeBytes: Number(updated.sizeBytes),
            mimeType: updated.detectedMimeType,
            originalName: updated.originalName,
            vehicleId: updated.vehicleId,
            sessionId: updated.sessionId,
          },
          syncStatus: 'PENDING',
        },
      });

      await writeAuditLog(tx, {
        actorUserId: req.auth!.userId,
        deviceId: req.auth!.deviceId,
        action: 'FILE_STORED_LOCALLY',
        entityType: 'FILE_METADATA',
        entityId: updated.id,
        ipAddress: req.ip,
        afterState: { originalName: updated.originalName, detectedMime, sha256: actualHash },
      });

      return updated;
    });

    res.json({
      file: { ...finalized, sizeBytes: Number(finalized.sizeBytes) },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Authenticated, Range-capable file streaming endpoint (supports offline PDF viewing & MP4/WEBM video seeking).
 */
filesRouter.get('/:id/content', requirePermission(PERMISSIONS.FILE_VIEW), async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const meta = await prisma.fileMetadata.findFirst({
      where: { id: paramStr(req, 'id'), deletedAt: null },
    });

    if (!meta || !['STORED_LOCAL', 'SYNCING_CLOUD', 'SYNCED_CLOUD'].includes(meta.uploadStatus)) {
      throw new AppError(404, 'FILE_UNAVAILABLE', 'File content is not stored locally on this server.');
    }

    const storage = getObjectStorage();
    const totalSize = Number(meta.sizeBytes);
    const rangeHeader = req.header('range');

    res.setHeader('Content-Type', meta.detectedMimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${meta.originalName.replace(/"/g, '')}"`
    );

    if (rangeHeader && /^bytes=\d+-\d*$/.test(rangeHeader)) {
      const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-');
      const start = Number(startStr);
      const end = endStr ? Math.min(totalSize - 1, Number(endStr)) : totalSize - 1;
      const obj = await storage.getObjectStream(meta.bucketName, meta.objectKey, { start, end });
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${obj.totalSize}`);
      res.setHeader('Content-Length', String(obj.contentLength));
      obj.stream.pipe(res);
      return;
    }

    const obj = await storage.getObjectStream(meta.bucketName, meta.objectKey);
    res.setHeader('Content-Length', String(obj.contentLength));
    obj.stream.pipe(res);
  } catch (err) {
    next(err);
  }
});

// Keep fs import referenced for potential direct disk verification helpers
void fs;

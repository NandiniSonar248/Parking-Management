import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand,
} from '@aws-sdk/client-s3';
import { getEnv } from '../config/env.js';

export interface ByteRange {
  start: number;
  end: number;
}

export interface StoredObjectStream {
  stream: Readable;
  contentLength: number;
  totalSize: number;
}

export interface ObjectStorageProvider {
  readonly driverName: 'local' | 's3';
  ensureReady(): Promise<void>;
  putObject(bucket: string, key: string, data: Buffer | Readable, contentType: string): Promise<void>;
  getObjectStream(bucket: string, key: string, range?: ByteRange): Promise<StoredObjectStream>;
  headObject(bucket: string, key: string): Promise<{ sizeBytes: number } | null>;
  deleteObject(bucket: string, key: string): Promise<void>;
  checkHealth(): Promise<{ ok: boolean; driver: string; detail?: string }>;
}

function sanitizeKeySegment(segment: string): string {
  const normalized = path.posix.normalize(segment).replace(/^(\.\.(\/|\\|$))+/, '');
  if (normalized.includes('..') || path.isAbsolute(normalized)) {
    throw new Error('Unsafe object key');
  }
  return normalized;
}

class LocalObjectStorageProvider implements ObjectStorageProvider {
  readonly driverName = 'local' as const;
  private readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
  }

  private resolvePath(bucket: string, key: string): string {
    const safeBucket = sanitizeKeySegment(bucket).replace(/[\\/]/g, '_');
    const safeKey = sanitizeKeySegment(key);
    const full = path.resolve(this.baseDir, safeBucket, safeKey);
    if (!full.startsWith(this.baseDir)) {
      throw new Error('Path traversal blocked');
    }
    return full;
  }

  async ensureReady(): Promise<void> {
    await fsp.mkdir(this.baseDir, { recursive: true });
  }

  async putObject(bucket: string, key: string, data: Buffer | Readable): Promise<void> {
    const target = this.resolvePath(bucket, key);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${Date.now()}`;
    if (Buffer.isBuffer(data)) {
      await fsp.writeFile(tmp, data);
    } else {
      await new Promise<void>((resolve, reject) => {
        const ws = fs.createWriteStream(tmp);
        data.pipe(ws);
        ws.on('finish', resolve);
        ws.on('error', reject);
        data.on('error', reject);
      });
    }
    await fsp.rename(tmp, target);
  }

  async getObjectStream(bucket: string, key: string, range?: ByteRange): Promise<StoredObjectStream> {
    const target = this.resolvePath(bucket, key);
    const stat = await fsp.stat(target);
    const totalSize = stat.size;
    if (range) {
      const start = Math.max(0, range.start);
      const end = Math.min(totalSize - 1, range.end);
      const stream = fs.createReadStream(target, { start, end });
      return {
        stream,
        contentLength: Math.max(0, end - start + 1),
        totalSize,
      };
    }
    return {
      stream: fs.createReadStream(target),
      contentLength: totalSize,
      totalSize,
    };
  }

  async headObject(bucket: string, key: string): Promise<{ sizeBytes: number } | null> {
    try {
      const stat = await fsp.stat(this.resolvePath(bucket, key));
      return { sizeBytes: stat.size };
    } catch {
      return null;
    }
  }

  async deleteObject(bucket: string, key: string): Promise<void> {
    try {
      await fsp.unlink(this.resolvePath(bucket, key));
    } catch {
      // ignore missing
    }
  }

  async checkHealth(): Promise<{ ok: boolean; driver: string; detail?: string }> {
    try {
      await this.ensureReady();
      return { ok: true, driver: 'local', detail: this.baseDir };
    } catch (err) {
      return { ok: false, driver: 'local', detail: (err as Error).message };
    }
  }
}

class S3ObjectStorageProvider implements ObjectStorageProvider {
  readonly driverName = 's3' as const;
  private readonly client: S3Client;
  private readonly defaultBucket: string;

  constructor() {
    const env = getEnv();
    this.defaultBucket = env.S3_BUCKET;
    this.client = new S3Client({
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      credentials: {
        accessKeyId: env.S3_ACCESS_KEY,
        secretAccessKey: env.S3_SECRET_KEY,
      },
    });
  }

  async ensureReady(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.defaultBucket }));
    } catch {
      await this.client.send(new CreateBucketCommand({ Bucket: this.defaultBucket }));
    }
  }

  async putObject(bucket: string, key: string, data: Buffer | Readable, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: sanitizeKeySegment(key),
        Body: data,
        ContentType: contentType,
      })
    );
  }

  async getObjectStream(bucket: string, key: string, range?: ByteRange): Promise<StoredObjectStream> {
    const head = await this.headObject(bucket, key);
    if (!head) {
      throw new Error('Object not found');
    }
    const rangeHeader = range ? `bytes=${range.start}-${range.end}` : undefined;
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: sanitizeKeySegment(key),
        Range: rangeHeader,
      })
    );
    const body = res.Body as Readable;
    return {
      stream: body,
      contentLength: res.ContentLength ?? head.sizeBytes,
      totalSize: head.sizeBytes,
    };
  }

  async headObject(bucket: string, key: string): Promise<{ sizeBytes: number } | null> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({ Bucket: bucket, Key: sanitizeKeySegment(key) })
      );
      return { sizeBytes: res.ContentLength ?? 0 };
    } catch {
      return null;
    }
  }

  async deleteObject(bucket: string, key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: bucket, Key: sanitizeKeySegment(key) })
    );
  }

  async checkHealth(): Promise<{ ok: boolean; driver: string; detail?: string }> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.defaultBucket }));
      return { ok: true, driver: 's3', detail: this.defaultBucket };
    } catch (err) {
      return { ok: false, driver: 's3', detail: (err as Error).message };
    }
  }
}

let cachedProvider: ObjectStorageProvider | null = null;

export function getObjectStorage(): ObjectStorageProvider {
  if (cachedProvider) return cachedProvider;
  const env = getEnv();
  cachedProvider =
    env.STORAGE_DRIVER === 's3'
      ? new S3ObjectStorageProvider()
      : new LocalObjectStorageProvider(env.LOCAL_STORAGE_PATH);
  return cachedProvider;
}

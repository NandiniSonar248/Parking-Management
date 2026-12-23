import dotenv from 'dotenv';
import path from 'node:path';
import { z } from 'zod';

// Load workspace root .env if present
dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });
dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().optional(),
  X_ZOHO_CATALYST_LISTEN_PORT: z.coerce.number().int().positive().optional(),
  LOCAL_SERVER_PORT: z.coerce.number().int().positive().default(4000),
  LOCAL_ORIGIN_URL: z.string().trim().url().default('https://park-b1.local'),
  CORS_ALLOWED_ORIGINS: z.string().default('http://localhost:5173,https://localhost:5173'),
  CROSS_ORIGIN_COOKIES: z.coerce.boolean().default(false),
  ENABLE_LOCAL_CRON_BACKUPS: z.coerce.boolean().default(true),
  DATABASE_URL: z.string().min(1),
  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(7),
  OFFLINE_GRACE_HOURS: z.coerce.number().int().positive().default(8),
  ENCRYPTION_MASTER_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, 'Must be 64 hex chars (32 bytes)'),
  BLIND_INDEX_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, 'Must be 64 hex chars (32 bytes)'),
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  LOCAL_STORAGE_PATH: z.string().default('./storage-data/local'),
  S3_ENDPOINT: z.string().default('http://127.0.0.1:9000'),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().default('parking-files'),
  S3_ACCESS_KEY: z.string().default('minioadmin'),
  S3_SECRET_KEY: z.string().default('CHANGE_ME_MINIO_SECRET'),
  S3_FORCE_PATH_STYLE: z.coerce.boolean().default(true),
  MAX_FILE_SIZE_MB: z.coerce.number().int().positive().default(250),
  BACKUP_DIR: z.string().default('./backups/local'),
  BACKUP_CRON_SCHEDULE: z.string().default('0 */6 * * *'),
  DISK_WARN_FREE_PERCENT: z.coerce.number().min(1).max(90).default(15),
  CLOUD_SYNC_ENABLED: z.coerce.boolean().default(false),
  CLOUD_API_URL: z.string().default('http://127.0.0.1:5000'),
  CLOUD_FACILITY_API_KEY: z.string().default(''),
  CLOUD_SYNC_INTERVAL_MS: z.coerce.number().int().positive().default(15000),
});

export type LocalEnv = z.infer<typeof envSchema>;

let cachedEnv: LocalEnv | null = null;

export function getEnv(): LocalEnv {
  if (cachedEnv) return cachedEnv;
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const formatted = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid local-server environment configuration: ${formatted}`);
  }
  if (
    parsed.data.NODE_ENV === 'production' &&
    (parsed.data.JWT_ACCESS_SECRET.includes('CHANGE_ME') ||
      parsed.data.ENCRYPTION_MASTER_KEY === '0'.repeat(64))
  ) {
    throw new Error('Refusing to start in production with placeholder cryptographic keys.');
  }
  cachedEnv = parsed.data;
  return cachedEnv;
}

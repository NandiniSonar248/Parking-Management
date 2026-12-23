import dotenv from 'dotenv';
import path from 'node:path';
import { z } from 'zod';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });
dotenv.config();

const cloudEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().optional(),
  CLOUD_SERVER_PORT: z.coerce.number().int().positive().default(5000),
  CLOUD_DATABASE_URL: z.string().min(1),
  CLOUD_FACILITY_API_KEY: z.string().min(16),
  CLOUD_STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  CLOUD_STORAGE_PATH: z.string().default('./storage-data/cloud'),
  CLOUD_S3_BUCKET: z.string().default('parking-cloud-archive'),
  S3_ENDPOINT: z.string().default('http://127.0.0.1:9010'),
  S3_REGION: z.string().default('us-east-1'),
  S3_ACCESS_KEY: z.string().default('cloudminio'),
  S3_SECRET_KEY: z.string().default('CHANGE_ME_CLOUD_MINIO'),
});

export type CloudEnv = z.infer<typeof cloudEnvSchema>;

let cached: CloudEnv | null = null;

export function getCloudEnv(): CloudEnv {
  if (cached) return cached;
  const parsed = cloudEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    throw new Error(
      `Invalid cloud-server environment: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`
    );
  }
  cached = parsed.data;
  return cached;
}

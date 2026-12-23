import path from 'node:path';
import dotenv from 'dotenv';
import { defineConfig } from 'prisma/config';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });
dotenv.config();

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
  datasource: {
    // Allow `prisma generate` to succeed even before `.env` is populated
    url: process.env.DATABASE_URL ?? 'postgresql://postgres:placeholder@127.0.0.1:5432/parking_local',
  },
});

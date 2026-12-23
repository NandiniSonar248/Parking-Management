import { PrismaPg } from '@prisma/adapter-pg';
import prismaPkg, { type PrismaClient as PrismaClientType } from '@prisma/client';

const PrismaClient = prismaPkg.PrismaClient;
export type * from '@prisma/client';
export type PrismaClient = PrismaClientType;
export { PrismaClient };

const globalForPrisma = globalThis as unknown as {
  __parkingPrisma?: PrismaClientType;
};

export function createPrismaClient(connectionString?: string): PrismaClientType {
  const url = connectionString ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is required to initialize PrismaClient with @prisma/adapter-pg.');
  }
  const adapter = new PrismaPg(
    {
      connectionString: url,
      max: 10,
      idleTimeoutMillis: 20_000,
      connectionTimeoutMillis: 15_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
    },
    {
      onPoolError: (err) => {
        console.warn('PostgreSQL pool error (auto-recovering):', err.message);
      },
      onConnectionError: (err) => {
        console.warn('PostgreSQL connection error (auto-recovering):', err.message);
      },
    }
  );
  return new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  });
}

export function getPrismaClient(): PrismaClientType {
  if (!globalForPrisma.__parkingPrisma) {
    globalForPrisma.__parkingPrisma = createPrismaClient();
  }
  return globalForPrisma.__parkingPrisma;
}

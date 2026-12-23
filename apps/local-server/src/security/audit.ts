import type { Prisma, PrismaClient } from '@parking/database';

export interface AuditEntry {
  actorUserId?: string | null;
  deviceId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  ipAddress?: string | null;
  beforeState?: unknown;
  afterState?: unknown;
}

export async function writeAuditLog(
  db: PrismaClient | Prisma.TransactionClient,
  entry: AuditEntry
): Promise<void> {
  await db.auditLog.create({
    data: {
      actorUserId: entry.actorUserId ?? null,
      deviceId: entry.deviceId ?? null,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId ?? null,
      ipAddress: entry.ipAddress ?? null,
      beforeState: (entry.beforeState ?? undefined) as Prisma.InputJsonValue | undefined,
      afterState: (entry.afterState ?? undefined) as Prisma.InputJsonValue | undefined,
    },
  });
}

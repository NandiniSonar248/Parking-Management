export const SYNC_STATUSES = [
  'PENDING',
  'PROCESSING',
  'SYNCED',
  'FAILED',
  'CONFLICT',
] as const;

export type SyncStatus = (typeof SYNC_STATUSES)[number];

export const CRM_SYNC_STATUSES = [
  'PENDING',
  'SYNCING',
  'SYNCED',
  'FAILED',
] as const;

export type CrmSyncStatus = (typeof CRM_SYNC_STATUSES)[number];

export const SYNC_OPERATION_TYPES = [
  'CREATE',
  'UPDATE',
  'DELETE',
  'ENTRY',
  'EXIT',
  'PAYMENT',
  'REFUND',
  'FILE_UPLOAD',
] as const;

export type SyncOperationType = (typeof SYNC_OPERATION_TYPES)[number];

export const ENTITY_TYPES = [
  'VEHICLE_OWNER',
  'VEHICLE',
  'PARKING_SESSION',
  'PARKING_SLOT',
  'PAYMENT',
  'PAYMENT_TRANSACTION',
  'FILE_METADATA',
  'CHAT_MESSAGE',
  'PARKING_RATE',
] as const;

export type EntityType = (typeof ENTITY_TYPES)[number];

export interface SyncOperationEnvelope<TPayload = Record<string, unknown>> {
  id: string;
  idempotencyKey: string;
  entityType: EntityType;
  entityId: string;
  operationType: SyncOperationType;
  deviceId: string;
  dependsOnId?: string | null;
  payloadVersion: number;
  payload: TPayload;
  syncStatus: SyncStatus;
  retryCount: number;
  nextRetryAt?: string | null;
  lastError?: string | null;
  conflictReason?: string | null;
  createdAt: string;
  updatedAt: string;
}

export const ENTITY_SYNC_PRIORITY: Record<EntityType, number> = {
  PARKING_RATE: 1,
  PARKING_SLOT: 2,
  VEHICLE_OWNER: 3,
  VEHICLE: 4,
  PARKING_SESSION: 5,
  PAYMENT: 6,
  PAYMENT_TRANSACTION: 7,
  FILE_METADATA: 8,
  CHAT_MESSAGE: 9,
};

/**
 * Exponential backoff with deterministic base and bounded cap + small jitter.
 */
export function calculateNextRetryDelayMs(
  retryCount: number,
  baseMs = 2_000,
  maxMs = 300_000,
  jitterRatio = 0.2
): number {
  const exp = Math.min(baseMs * Math.pow(2, Math.max(0, retryCount)), maxMs);
  const jitter = Math.floor(Math.random() * exp * jitterRatio);
  return Math.min(exp + jitter, maxMs);
}

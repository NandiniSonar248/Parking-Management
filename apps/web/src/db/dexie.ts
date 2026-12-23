import Dexie, { type Table } from 'dexie';
import type { CrmSyncStatus, EntityType, RateSnapshot, SyncOperationType, SyncStatus } from '@parking/shared';

export interface LocalFacility {
  id: string;
  code: string;
  name: string;
  address?: string | null;
  localOriginUrl: string;
  totalCapacity: number;
  qrPublicToken: string;
  updatedAt: string;
}

export interface LocalZone {
  id: string;
  facilityId: string;
  code: string;
  name: string;
  floorLevel: string;
  capacity: number;
  qrPublicToken?: string | null;
}

export interface LocalSlot {
  id: string;
  zoneId: string;
  slotNumber: string;
  vehicleType: 'CAR' | 'BIKE' | 'SUV' | 'COMMERCIAL';
  status: 'AVAILABLE' | 'OCCUPIED' | 'RESERVED' | 'MAINTENANCE';
  version: number;
}

export interface LocalRate {
  id: string;
  facilityId: string;
  vehicleType: 'CAR' | 'BIKE' | 'SUV' | 'COMMERCIAL';
  name: string;
  currency: string;
  gracePeriodMins: number;
  baseFee: number;
  hourlyRate: number;
  dailyMaxRate: number;
  isActive: boolean;
}

export interface LocalVehicleOwner {
  id: string;
  fullName: string;
  phone: string;
  phoneLast4: string;
  email?: string | null;
  notes?: string | null;
  version: number;
  syncStatus: SyncStatus;
  updatedAt: string;
}

export interface LocalVehicle {
  id: string;
  registrationNumber: string;
  vehicleType: 'CAR' | 'BIKE' | 'SUV' | 'COMMERCIAL';
  brand?: string | null;
  model?: string | null;
  color?: string | null;
  ownerId: string;
  ownerName: string;
  ownerPhoneLast4: string;
  version: number;
  syncStatus: SyncStatus;
  updatedAt: string;
}

export interface LocalParkingSession {
  id: string;
  sessionCode: string;
  facilityId: string;
  vehicleId: string;
  registrationNumber: string;
  vehicleType: 'CAR' | 'BIKE' | 'SUV' | 'COMMERCIAL';
  ownerName: string;
  slotId: string;
  slotNumber: string;
  rateId: string;
  rateSnapshot: RateSnapshot;
  entryTime: string;
  exitTime?: string | null;
  durationMinutes?: number | null;
  calculatedFee: number;
  discountAmount: number;
  finalAmount: number;
  parkingStatus: 'PARKED' | 'EXITED' | 'CANCELLED';
  paymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'REFUNDED' | 'OVERDUE';
  qrPublicToken: string;
  version: number;
  syncStatus: SyncStatus;
  updatedAt: string;
}

export interface LocalPayment {
  id: string;
  sessionId: string;
  receiptNumber: string;
  amountDue: number;
  amountPaid: number;
  amountRefunded: number;
  currency: string;
  paymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'REFUNDED' | 'OVERDUE';
  version: number;
  syncStatus: SyncStatus;
  updatedAt: string;
}

export interface LocalPaymentTransaction {
  id: string;
  paymentId: string;
  idempotencyKey: string;
  transactionType: 'CHARGE' | 'PAYMENT' | 'REFUND' | 'ADJUSTMENT';
  method: 'CASH' | 'OFFLINE_CARD_TERMINAL' | 'OFFLINE_UPI_MANUAL' | 'CORPORATE_VOUCHER' | 'ONLINE_GATEWAY';
  amount: number;
  verificationState: 'RECORDED_LOCALLY' | 'VERIFIED' | 'FAILED_VERIFICATION';
  externalReference?: string | null;
  notes?: string | null;
  recordedAt: string;
  syncStatus: SyncStatus;
}

export interface LocalFileMetadata {
  id: string;
  originalName: string;
  mimeType: string;
  extension: string;
  sizeBytes: number;
  sha256Checksum: string;
  totalChunks: number;
  uploadedChunks: number;
  uploadStatus:
    | 'PENDING_LOCAL'
    | 'UPLOADING_LOCAL'
    | 'STORED_LOCAL'
    | 'SYNCING_CLOUD'
    | 'SYNCED_CLOUD'
    | 'FAILED'
    | 'CORRUPTED';
  vehicleId?: string | null;
  sessionId?: string | null;
  hasLocalBlob: boolean;
  syncStatus: SyncStatus;
  createdAt: string;
}

export interface LocalFileChunk {
  id: string; // `${fileId}:${chunkIndex}`
  fileId: string;
  chunkIndex: number;
  data: Blob;
}

export interface LocalChatMessage {
  id: string;
  sessionId?: string | null;
  vehicleId?: string | null;
  ownerId?: string | null;
  registrationNumber?: string | null;
  senderUserId?: string | null;
  senderName: string;
  channel: string;
  messageText: string;
  syncStatus: SyncStatus;
  crmSyncStatus?: CrmSyncStatus | null;
  crmRecordId?: string | null;
  crmLastError?: string | null;
  crmSyncedAt?: string | null;
  createdAt: string;
}

export interface OutboxItem {
  id: string;
  idempotencyKey: string;
  entityType: EntityType;
  entityId: string;
  operationType: SyncOperationType;
  dependsOnId?: string | null;
  payloadVersion: number;
  payload: Record<string, unknown>;
  syncStatus: SyncStatus;
  retryCount: number;
  nextRetryAt?: string | null;
  lastError?: string | null;
  conflictReason?: string | null;
  serverRecord?: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface SyncMetaRecord {
  key: string;
  value: unknown;
  updatedAt: string;
}

export class ParkingDexieDB extends Dexie {
  facilities!: Table<LocalFacility, string>;
  zones!: Table<LocalZone, string>;
  slots!: Table<LocalSlot, string>;
  rates!: Table<LocalRate, string>;
  vehicleOwners!: Table<LocalVehicleOwner, string>;
  vehicles!: Table<LocalVehicle, string>;
  parkingSessions!: Table<LocalParkingSession, string>;
  payments!: Table<LocalPayment, string>;
  paymentTransactions!: Table<LocalPaymentTransaction, string>;
  files!: Table<LocalFileMetadata, string>;
  fileChunks!: Table<LocalFileChunk, string>;
  chatMessages!: Table<LocalChatMessage, string>;
  outbox!: Table<OutboxItem, string>;
  syncMeta!: Table<SyncMetaRecord, string>;

  constructor(dbName = 'smart-parking-offline-db') {
    super(dbName);
    this.version(1).stores({
      facilities: 'id, code, qrPublicToken',
      zones: 'id, facilityId, code, qrPublicToken',
      slots: 'id, zoneId, slotNumber, status, vehicleType',
      rates: 'id, facilityId, vehicleType, isActive',
      vehicleOwners: 'id, fullName, phoneLast4, syncStatus',
      vehicles: 'id, registrationNumber, vehicleType, ownerId, ownerName, syncStatus, updatedAt',
      parkingSessions:
        'id, sessionCode, facilityId, vehicleId, registrationNumber, slotId, slotNumber, parkingStatus, paymentStatus, qrPublicToken, entryTime, syncStatus',
      payments: 'id, sessionId, receiptNumber, paymentStatus, syncStatus',
      paymentTransactions: 'id, paymentId, idempotencyKey, verificationState, recordedAt, syncStatus',
      files: 'id, vehicleId, sessionId, uploadStatus, syncStatus, createdAt',
      fileChunks: 'id, fileId, chunkIndex',
      chatMessages: 'id, sessionId, channel, createdAt, syncStatus',
      outbox: 'id, idempotencyKey, entityType, entityId, syncStatus, dependsOnId, nextRetryAt, createdAt',
      syncMeta: 'key',
    });

    this.version(2).stores({
      payments: 'id, sessionId, receiptNumber, paymentStatus, syncStatus, updatedAt',
    });

    this.version(3).stores({
      chatMessages: 'id, sessionId, vehicleId, ownerId, channel, createdAt, syncStatus, crmSyncStatus',
    });
  }
}

export const db = new ParkingDexieDB();

import { z } from 'zod';
import { ENTITY_TYPES, SYNC_OPERATION_TYPES } from '../types/sync.js';

export const VEHICLE_TYPES = ['CAR', 'BIKE', 'SUV', 'COMMERCIAL'] as const;
export const SLOT_STATUSES = ['AVAILABLE', 'OCCUPIED', 'RESERVED', 'MAINTENANCE'] as const;
export const PARKING_STATUSES = ['PARKED', 'EXITED', 'CANCELLED'] as const;
export const PAYMENT_STATUSES = ['UNPAID', 'PARTIALLY_PAID', 'PAID', 'REFUNDED', 'OVERDUE'] as const;
export const PAYMENT_METHODS = [
  'CASH',
  'OFFLINE_CARD_TERMINAL',
  'OFFLINE_UPI_MANUAL',
  'CORPORATE_VOUCHER',
  'ONLINE_GATEWAY',
] as const;
export const PAYMENT_VERIFICATION_STATES = [
  'RECORDED_LOCALLY',
  'VERIFIED',
  'FAILED_VERIFICATION',
] as const;
export const TRANSACTION_TYPES = ['CHARGE', 'PAYMENT', 'REFUND', 'ADJUSTMENT'] as const;

export const ALLOWED_FILE_EXTENSIONS = [
  'jpg',
  'jpeg',
  'png',
  'webp',
  'pdf',
  'docx',
  'xlsx',
  'txt',
  'csv',
  'json',
  'mp3',
  'wav',
  'aac',
  'm4a',
  'ogg',
  'mp4',
  'webm',
] as const;

export const ALLOWED_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
  'text/csv',
  'application/json',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/vnd.wave',
  'audio/aac',
  'audio/x-aac',
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'audio/ogg',
  'application/ogg',
  'audio/webm',
  'video/mp4',
  'video/webm',
] as const;

export function normalizeRegistrationNumber(value: string): string {
  return value.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
}

export const loginSchema = z.object({
  username: z.string().trim().min(2).max(64),
  password: z.string().min(8).max(128),
  deviceCode: z.string().trim().min(2).max(64).optional(),
});

export const registerDeviceSchema = z.object({
  facilityId: z.string().uuid(),
  deviceCode: z.string().trim().min(3).max(64).regex(/^[A-Z0-9_-]+$/i),
  name: z.string().trim().min(2).max(100),
  deviceType: z.enum(['TABLET', 'KIOSK', 'SCANNER', 'WORKSTATION']),
});

export const vehicleOwnerInputSchema = z.object({
  id: z.string().uuid().optional(),
  fullName: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(6).max(24),
  email: z.string().trim().email().optional().or(z.literal('')),
  notes: z.string().trim().max(500).optional(),
});

export const vehicleInputSchema = z.object({
  id: z.string().uuid().optional(),
  registrationNumber: z
    .string()
    .trim()
    .min(3)
    .max(20)
    .transform(normalizeRegistrationNumber),
  vehicleType: z.enum(VEHICLE_TYPES),
  brand: z.string().trim().max(60).optional(),
  model: z.string().trim().max(60).optional(),
  color: z.string().trim().max(40).optional(),
  owner: vehicleOwnerInputSchema,
});

export const vehicleUpdateSchema = z.object({
  vehicleType: z.enum(VEHICLE_TYPES).optional(),
  brand: z.string().trim().max(60).optional(),
  model: z.string().trim().max(60).optional(),
  color: z.string().trim().max(40).optional(),
  ownerName: z.string().trim().min(2).max(120).optional(),
  ownerPhone: z.string().trim().min(6).max(24).optional(),
  expectedVersion: z.number().int().positive(),
});

export const parkingEntrySchema = z.object({
  idempotencyKey: z.string().uuid(),
  sessionId: z.string().uuid().optional(),
  facilityId: z.string().uuid(),
  vehicleId: z.string().uuid().optional(),
  vehicle: vehicleInputSchema.optional(),
  slotId: z.string().uuid(),
  entryTime: z.string().datetime().optional(),
  qrPublicToken: z.string().min(16).max(120).optional(),
});

export const parkingExitSchema = z.object({
  idempotencyKey: z.string().uuid(),
  exitTime: z.string().datetime().optional(),
  discountAmount: z.number().min(0).max(100_000).default(0),
});

export const recordPaymentSchema = z.object({
  idempotencyKey: z.string().uuid(),
  sessionId: z.string().uuid(),
  method: z.enum(PAYMENT_METHODS),
  amount: z.number().positive().max(1_000_000),
  externalReference: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(400).optional(),
  recordedOffline: z.boolean().default(false),
});

export const refundPaymentSchema = z.object({
  idempotencyKey: z.string().uuid(),
  paymentId: z.string().uuid(),
  amount: z.number().positive().max(1_000_000),
  reason: z.string().trim().min(3).max(300),
});

export const parkingRateSchema = z.object({
  facilityId: z.string().uuid(),
  vehicleType: z.enum(VEHICLE_TYPES),
  name: z.string().trim().min(2).max(100),
  currency: z.string().trim().length(3).default('INR'),
  gracePeriodMins: z.number().int().min(0).max(180).default(15),
  baseFee: z.number().min(0).max(10_000),
  hourlyRate: z.number().min(0).max(10_000),
  dailyMaxRate: z.number().min(0).max(100_000),
});

export const fileUploadInitSchema = z.object({
  fileId: z.string().uuid().optional(),
  originalName: z.string().trim().min(1).max(255),
  mimeType: z.enum(ALLOWED_MIME_TYPES),
  sizeBytes: z.number().int().positive(),
  sha256Checksum: z.string().regex(/^[a-f0-9]{64}$/i),
  totalChunks: z.number().int().min(1).max(10_000),
  vehicleId: z.string().uuid().optional(),
  sessionId: z.string().uuid().optional(),
});

export const chatMessageSchema = z.object({
  id: z.string().uuid().optional(),
  sessionId: z.string().uuid().nullable().optional(),
  vehicleId: z.string().uuid().nullable().optional(),
  ownerId: z.string().uuid().nullable().optional(),
  registrationNumber: z.string().trim().max(32).nullable().optional(),
  channel: z.string().trim().min(2).max(64).default('FACILITY_GENERAL'),
  messageText: z.string().trim().min(1).max(2000),
  createdAt: z.string().datetime().optional(),
});

export const syncOperationInputSchema = z.object({
  id: z.string().uuid(),
  idempotencyKey: z.string().uuid(),
  entityType: z.enum(ENTITY_TYPES),
  entityId: z.string().uuid(),
  operationType: z.enum(SYNC_OPERATION_TYPES),
  dependsOnId: z.string().uuid().nullable().optional(),
  payloadVersion: z.number().int().min(1).default(1),
  payload: z.record(z.unknown()),
  createdAt: z.string().datetime(),
});

export const syncPushRequestSchema = z.object({
  deviceId: z.string().uuid(),
  operations: z.array(syncOperationInputSchema).min(1).max(100),
});

export const createFacilitySchema = z.object({
  code: z
    .string()
    .trim()
    .min(2)
    .max(32)
    .regex(/^[A-Z0-9_-]+$/i)
    .transform((v) => v.toUpperCase()),
  name: z.string().trim().min(2).max(120),
  address: z.string().trim().max(240).optional(),
  timezone: z.string().trim().min(2).max(64).default('Asia/Kolkata'),
  localOriginUrl: z.string().url().optional(),
});

export const createZoneWithSlotsSchema = z.object({
  code: z
    .string()
    .trim()
    .min(2)
    .max(32)
    .regex(/^[A-Z0-9_-]+$/i)
    .transform((v) => v.toUpperCase()),
  name: z.string().trim().min(2).max(120),
  floorLevel: z.string().trim().min(1).max(20),
  carSlots: z.number().int().min(0).max(500).default(0),
  bikeSlots: z.number().int().min(0).max(500).default(0),
  suvSlots: z.number().int().min(0).max(500).default(0),
  commercialSlots: z.number().int().min(0).max(500).default(0),
});

export const addSlotsBatchSchema = z.object({
  vehicleType: z.enum(VEHICLE_TYPES),
  prefix: z.string().trim().min(1).max(20),
  count: z.number().int().min(1).max(200),
});

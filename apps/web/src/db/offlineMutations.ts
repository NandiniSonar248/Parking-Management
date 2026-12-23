import {
  ALLOWED_FILE_EXTENSIONS,
  ALLOWED_MIME_TYPES,
  calculateParkingFee,
  generateOpaqueSessionToken,
  normalizeRegistrationNumber,
  recordPaymentSchema,
  vehicleInputSchema,
  type RateSnapshot,
} from '@parking/shared';
import { db, type LocalFileMetadata, type OutboxItem } from './dexie';

export interface OfflineEntryInput {
  facilityId: string;
  slotId: string;
  registrationNumber: string;
  vehicleType: 'CAR' | 'BIKE' | 'SUV' | 'COMMERCIAL';
  brand?: string;
  model?: string;
  color?: string;
  ownerName: string;
  ownerPhone: string;
  ownerEmail?: string;
  ownerNotes?: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function newUuid(): string {
  return crypto.randomUUID();
}

function makeSessionCode(entryIso: string): string {
  const datePart = entryIso.slice(0, 10).replace(/-/g, '');
  const rand = crypto.getRandomValues(new Uint8Array(3));
  const hex = Array.from(rand, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  return `PK-${datePart}-${hex}`;
}

/**
 * Registers vehicle (if new) and creates an active parking session + payment + QR + outbox items
 * inside one atomic IndexedDB transaction. Works 100% offline.
 */
export async function createOfflineVehicleAndEntry(input: OfflineEntryInput) {
  const validatedVehicle = vehicleInputSchema.parse({
    registrationNumber: input.registrationNumber,
    vehicleType: input.vehicleType,
    brand: input.brand,
    model: input.model,
    color: input.color,
    owner: {
      fullName: input.ownerName,
      phone: input.ownerPhone,
      email: input.ownerEmail ?? '',
      notes: input.ownerNotes,
    },
  });

  const normalizedReg = normalizeRegistrationNumber(validatedVehicle.registrationNumber);
  const ts = nowIso();

  return db.transaction(
    'rw',
    [
      db.vehicleOwners,
      db.vehicles,
      db.slots,
      db.rates,
      db.parkingSessions,
      db.payments,
      db.outbox,
    ],
    async () => {
      // 1. Check slot availability in IndexedDB
      const slot = await db.slots.get(input.slotId);
      if (!slot) throw new Error('Selected parking slot not found in local cache.');
      if (slot.status !== 'AVAILABLE') {
        throw new Error(`Slot ${slot.slotNumber} is currently ${slot.status}.`);
      }

      // 2. Find or create Vehicle & prevent duplicate active session
      let vehicle = await db.vehicles.where('registrationNumber').equals(normalizedReg).first();
      let ownerOpId: string | null = null;
      let vehicleOpId: string | null = null;

      if (vehicle) {
        const activeSession = await db.parkingSessions
          .where('vehicleId')
          .equals(vehicle.id)
          .and((s) => s.parkingStatus === 'PARKED')
          .first();
        if (activeSession) {
          throw new Error(
            `Vehicle ${normalizedReg} already has an active parking session in slot ${activeSession.slotNumber}.`
          );
        }
      } else {
        const ownerId = newUuid();
        const digits = validatedVehicle.owner.phone.replace(/\s+/g, '');
        const phoneLast4 = digits.slice(-4).padStart(4, '*');

        await db.vehicleOwners.put({
          id: ownerId,
          fullName: validatedVehicle.owner.fullName,
          phone: validatedVehicle.owner.phone,
          phoneLast4,
          email: validatedVehicle.owner.email || null,
          notes: validatedVehicle.owner.notes || null,
          version: 1,
          syncStatus: 'PENDING',
          updatedAt: ts,
        });

        ownerOpId = newUuid();
        await db.outbox.put({
          id: ownerOpId,
          idempotencyKey: newUuid(),
          entityType: 'VEHICLE_OWNER',
          entityId: ownerId,
          operationType: 'CREATE',
          dependsOnId: null,
          payloadVersion: 1,
          payload: {
            fullName: validatedVehicle.owner.fullName,
            phone: validatedVehicle.owner.phone,
            email: validatedVehicle.owner.email || null,
            notes: validatedVehicle.owner.notes || null,
          },
          syncStatus: 'PENDING',
          retryCount: 0,
          createdAt: ts,
          updatedAt: ts,
        });

        const vehicleId = newUuid();
        vehicle = {
          id: vehicleId,
          registrationNumber: normalizedReg,
          vehicleType: validatedVehicle.vehicleType,
          brand: validatedVehicle.brand ?? null,
          model: validatedVehicle.model ?? null,
          color: validatedVehicle.color ?? null,
          ownerId,
          ownerName: validatedVehicle.owner.fullName,
          ownerPhoneLast4: phoneLast4,
          version: 1,
          syncStatus: 'PENDING',
          updatedAt: ts,
        };
        await db.vehicles.put(vehicle);

        vehicleOpId = newUuid();
        await db.outbox.put({
          id: vehicleOpId,
          idempotencyKey: newUuid(),
          entityType: 'VEHICLE',
          entityId: vehicleId,
          operationType: 'CREATE',
          dependsOnId: ownerOpId,
          payloadVersion: 1,
          payload: {
            registrationNumber: normalizedReg,
            vehicleType: validatedVehicle.vehicleType,
            brand: validatedVehicle.brand ?? null,
            model: validatedVehicle.model ?? null,
            color: validatedVehicle.color ?? null,
            ownerId,
          },
          syncStatus: 'PENDING',
          retryCount: 0,
          createdAt: ts,
          updatedAt: ts,
        });
      }

      // 3. Capture active rate snapshot
      const rate = await db.rates
        .where('vehicleType')
        .equals(vehicle.vehicleType)
        .and((r) => r.isActive)
        .first();

      const rateSnapshot: RateSnapshot = rate
        ? {
            rateId: rate.id,
            name: rate.name,
            vehicleType: rate.vehicleType,
            currency: rate.currency,
            gracePeriodMins: rate.gracePeriodMins,
            baseFee: rate.baseFee,
            hourlyRate: rate.hourlyRate,
            dailyMaxRate: rate.dailyMaxRate,
            capturedAt: ts,
          }
        : {
            rateId: 'offline-fallback',
            name: `${vehicle.vehicleType} Default`,
            vehicleType: vehicle.vehicleType,
            currency: 'INR',
            gracePeriodMins: 15,
            baseFee: 50,
            hourlyRate: 30,
            dailyMaxRate: 300,
            capturedAt: ts,
          };

      const sessionId = newUuid();
      const sessionCode = makeSessionCode(ts);
      const qrPublicToken = generateOpaqueSessionToken();

      // 4. Mark slot OCCUPIED locally
      await db.slots.update(slot.id, { status: 'OCCUPIED', version: slot.version + 1 });

      // 5. Create session + initial payment record
      const session = {
        id: sessionId,
        sessionCode,
        facilityId: input.facilityId,
        vehicleId: vehicle.id,
        registrationNumber: vehicle.registrationNumber,
        vehicleType: vehicle.vehicleType,
        ownerName: vehicle.ownerName,
        slotId: slot.id,
        slotNumber: slot.slotNumber,
        rateId: rateSnapshot.rateId,
        rateSnapshot,
        entryTime: ts,
        exitTime: null,
        durationMinutes: null,
        calculatedFee: 0,
        discountAmount: 0,
        finalAmount: 0,
        parkingStatus: 'PARKED' as const,
        paymentStatus: 'UNPAID' as const,
        qrPublicToken,
        version: 1,
        syncStatus: 'PENDING' as const,
        updatedAt: ts,
      };
      await db.parkingSessions.put(session);

      const paymentId = newUuid();
      await db.payments.put({
        id: paymentId,
        sessionId,
        receiptNumber: `RCPT-${sessionCode}`,
        amountDue: 0,
        amountPaid: 0,
        amountRefunded: 0,
        currency: rateSnapshot.currency,
        paymentStatus: 'UNPAID',
        version: 1,
        syncStatus: 'PENDING',
        updatedAt: ts,
      });

      const entryOpId = newUuid();
      await db.outbox.put({
        id: entryOpId,
        idempotencyKey: newUuid(),
        entityType: 'PARKING_SESSION',
        entityId: sessionId,
        operationType: 'ENTRY',
        dependsOnId: vehicleOpId,
        payloadVersion: 1,
        payload: {
          facilityId: input.facilityId,
          vehicleId: vehicle.id,
          slotId: slot.id,
          entryTime: ts,
          qrPublicToken,
        },
        syncStatus: 'PENDING',
        retryCount: 0,
        createdAt: ts,
        updatedAt: ts,
      });

      return { session, outboxId: entryOpId };
    }
  );
}

/**
 * Records a vehicle exit offline inside IndexedDB + transactional outbox.
 */
export async function recordOfflineExit(sessionId: string, discountAmount = 0) {
  const ts = nowIso();
  return db.transaction(
    'rw',
    [db.parkingSessions, db.slots, db.payments, db.outbox],
    async () => {
      const session = await db.parkingSessions.get(sessionId);
      if (!session) throw new Error('Parking session not found locally.');
      if (session.parkingStatus !== 'PARKED') {
        throw new Error(`Session is already ${session.parkingStatus}.`);
      }

      const fee = calculateParkingFee(session.entryTime, ts, session.rateSnapshot);
      const discount = Math.min(discountAmount, fee.calculatedFee);
      const finalAmount = Math.max(0, Number((fee.calculatedFee - discount).toFixed(2)));

      const payment = await db.payments.where('sessionId').equals(sessionId).first();
      const paid = payment ? payment.amountPaid : 0;
      const nextPaymentStatus =
        finalAmount === 0 || paid >= finalAmount
          ? 'PAID'
          : paid > 0
            ? 'PARTIALLY_PAID'
            : 'UNPAID';

      if (payment) {
        await db.payments.update(payment.id, {
          amountDue: finalAmount,
          paymentStatus: nextPaymentStatus,
          version: payment.version + 1,
          syncStatus: 'PENDING',
          updatedAt: ts,
        });
      }

      const slot = await db.slots.get(session.slotId);
      if (slot) {
        await db.slots.update(slot.id, { status: 'AVAILABLE', version: slot.version + 1 });
      }

      await db.parkingSessions.update(sessionId, {
        exitTime: ts,
        durationMinutes: fee.durationMinutes,
        calculatedFee: fee.calculatedFee,
        discountAmount: discount,
        finalAmount,
        parkingStatus: 'EXITED',
        paymentStatus: nextPaymentStatus,
        version: session.version + 1,
        syncStatus: 'PENDING',
        updatedAt: ts,
      });

      // Find any pending ENTRY op for this session so EXIT executes after ENTRY on sync
      const pendingEntryOp = await db.outbox
        .where('entityId')
        .equals(sessionId)
        .and((o) => o.operationType === 'ENTRY' && o.syncStatus !== 'SYNCED')
        .first();

      const outboxId = newUuid();
      await db.outbox.put({
        id: outboxId,
        idempotencyKey: newUuid(),
        entityType: 'PARKING_SESSION',
        entityId: sessionId,
        operationType: 'EXIT',
        dependsOnId: pendingEntryOp?.id ?? null,
        payloadVersion: session.version + 1,
        payload: {
          exitTime: ts,
          discountAmount: discount,
        },
        syncStatus: 'PENDING',
        retryCount: 0,
        createdAt: ts,
        updatedAt: ts,
      });

      return { finalAmount, durationMinutes: fee.durationMinutes, outboxId };
    }
  );
}

/**
 * Records a payment locally in IndexedDB. Strictly marks verificationState = RECORDED_LOCALLY.
 */
export async function recordOfflinePayment(input: {
  sessionId: string;
  method: 'CASH' | 'OFFLINE_CARD_TERMINAL' | 'OFFLINE_UPI_MANUAL' | 'CORPORATE_VOUCHER' | 'ONLINE_GATEWAY';
  amount: number;
  externalReference?: string;
  notes?: string;
}) {
  const idempotencyKey = newUuid();
  const validated = recordPaymentSchema.parse({
    ...input,
    idempotencyKey,
    recordedOffline: true,
  });
  const ts = nowIso();

  return db.transaction(
    'rw',
    [db.parkingSessions, db.payments, db.paymentTransactions, db.outbox],
    async () => {
      const session = await db.parkingSessions.get(validated.sessionId);
      if (!session) throw new Error('Session not found locally.');

      let payment = await db.payments.where('sessionId').equals(session.id).first();
      if (!payment) {
        const fee = calculateParkingFee(session.entryTime, ts, session.rateSnapshot);
        payment = {
          id: newUuid(),
          sessionId: session.id,
          receiptNumber: `RCPT-${session.sessionCode}`,
          amountDue: fee.calculatedFee,
          amountPaid: 0,
          amountRefunded: 0,
          currency: session.rateSnapshot.currency,
          paymentStatus: 'UNPAID',
          version: 1,
          syncStatus: 'PENDING',
          updatedAt: ts,
        };
        await db.payments.put(payment);
      }

      const txId = newUuid();
      await db.paymentTransactions.put({
        id: txId,
        paymentId: payment.id,
        idempotencyKey,
        transactionType: 'PAYMENT',
        method: validated.method,
        amount: validated.amount,
        verificationState: 'RECORDED_LOCALLY',
        externalReference: validated.externalReference ?? null,
        notes: validated.notes ?? null,
        recordedAt: ts,
        syncStatus: 'PENDING',
      });

      const liveDue =
        session.parkingStatus === 'EXITED'
          ? session.finalAmount
          : Math.max(
              payment.amountDue,
              calculateParkingFee(session.entryTime, ts, session.rateSnapshot).calculatedFee
            );
      const newPaid = payment.amountPaid + validated.amount;
      const nextStatus = newPaid >= liveDue ? 'PAID' : 'PARTIALLY_PAID';

      await db.payments.update(payment.id, {
        amountDue: liveDue,
        amountPaid: newPaid,
        paymentStatus: nextStatus,
        version: payment.version + 1,
        syncStatus: 'PENDING',
        updatedAt: ts,
      });

      await db.parkingSessions.update(session.id, {
        paymentStatus: nextStatus,
        syncStatus: 'PENDING',
        updatedAt: ts,
      });

      const pendingEntryOp = await db.outbox
        .where('entityId')
        .equals(session.id)
        .and((o) => o.operationType === 'ENTRY' && o.syncStatus !== 'SYNCED')
        .first();

      const outboxId = newUuid();
      await db.outbox.put({
        id: outboxId,
        idempotencyKey,
        entityType: 'PAYMENT_TRANSACTION',
        entityId: txId,
        operationType: 'PAYMENT',
        dependsOnId: pendingEntryOp?.id ?? null,
        payloadVersion: payment.version + 1,
        payload: {
          sessionId: session.id,
          method: validated.method,
          amount: validated.amount,
          externalReference: validated.externalReference,
          notes: validated.notes,
        },
        syncStatus: 'PENDING',
        retryCount: 0,
        createdAt: ts,
        updatedAt: ts,
      });

      return { transactionId: txId, outboxId, verificationState: 'RECORDED_LOCALLY' as const };
    }
  );
}

/**
 * Stages a file offline into IndexedDB chunks with SHA-256 checksum for preview and later resumable sync.
 */
export async function stageOfflineFile(
  file: File,
  opts: { vehicleId?: string; sessionId?: string; maxFileSizeMb?: number }
): Promise<LocalFileMetadata> {
  const maxBytes = (opts.maxFileSizeMb ?? 250) * 1024 * 1024;
  if (file.size > maxBytes) {
    throw new Error(`File exceeds maximum size limit of ${opts.maxFileSizeMb ?? 250} MB.`);
  }

  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (!ALLOWED_FILE_EXTENSIONS.includes(ext as (typeof ALLOWED_FILE_EXTENSIONS)[number])) {
    throw new Error(`File extension .${ext} is not allowed.`);
  }

  const mime = file.type || inferMimeFromExtension(ext);
  if (!ALLOWED_MIME_TYPES.includes(mime as (typeof ALLOWED_MIME_TYPES)[number])) {
    throw new Error(`MIME type ${mime} is not supported.`);
  }

  const arrayBuffer = await file.arrayBuffer();
  const digestBuffer = await crypto.subtle.digest('SHA-256', arrayBuffer);
  const sha256Checksum = Array.from(new Uint8Array(digestBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const CHUNK_SIZE = 1024 * 1024; // 1 MB chunks for resumable upload
  const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
  const fileId = newUuid();
  const ts = nowIso();

  const meta: LocalFileMetadata = {
    id: fileId,
    originalName: file.name,
    mimeType: mime,
    extension: ext,
    sizeBytes: file.size,
    sha256Checksum,
    totalChunks,
    uploadedChunks: 0,
    uploadStatus: 'PENDING_LOCAL',
    vehicleId: opts.vehicleId ?? null,
    sessionId: opts.sessionId ?? null,
    hasLocalBlob: true,
    syncStatus: 'PENDING',
    createdAt: ts,
  };

  await db.transaction('rw', [db.files, db.fileChunks, db.outbox], async () => {
    await db.files.put(meta);
    for (let i = 0; i < totalChunks; i++) {
      const start = i * CHUNK_SIZE;
      const end = Math.min(file.size, start + CHUNK_SIZE);
      const blob = new Blob([arrayBuffer.slice(start, end)], { type: mime });
      await db.fileChunks.put({
        id: `${fileId}:${i}`,
        fileId,
        chunkIndex: i,
        data: blob,
      });
    }

    let dependsOnId: string | null = null;
    if (opts.sessionId) {
      const pendingEntry = await db.outbox
        .where('entityId')
        .equals(opts.sessionId)
        .and((o) => o.operationType === 'ENTRY' && o.syncStatus !== 'SYNCED')
        .first();
      dependsOnId = pendingEntry?.id ?? null;
    }

    const op: OutboxItem = {
      id: newUuid(),
      idempotencyKey: newUuid(),
      entityType: 'FILE_METADATA',
      entityId: fileId,
      operationType: 'FILE_UPLOAD',
      dependsOnId,
      payloadVersion: 1,
      payload: {
        fileId,
        originalName: file.name,
        mimeType: mime,
        sizeBytes: file.size,
        sha256Checksum,
        totalChunks,
        vehicleId: opts.vehicleId ?? null,
        sessionId: opts.sessionId ?? null,
      },
      syncStatus: 'PENDING',
      retryCount: 0,
      createdAt: ts,
      updatedAt: ts,
    };
    await db.outbox.put(op);
  });

  return meta;
}

export async function assembleLocalFileBlob(fileId: string): Promise<Blob | null> {
  const meta = await db.files.get(fileId);
  if (!meta) return null;
  const chunks = await db.fileChunks.where('fileId').equals(fileId).sortBy('chunkIndex');
  if (chunks.length !== meta.totalChunks) return null;
  return new Blob(
    chunks.map((c) => c.data),
    { type: meta.mimeType }
  );
}

function inferMimeFromExtension(ext: string): string {
  const map: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    txt: 'text/plain',
    csv: 'text/csv',
    json: 'application/json',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    aac: 'audio/aac',
    m4a: 'audio/mp4',
    ogg: 'audio/ogg',
    mp4: 'video/mp4',
    webm: 'video/webm',
  };
  return map[ext] ?? 'application/octet-stream';
}

export interface OfflineCustomerChatInput {
  vehicleId: string;
  ownerId: string;
  registrationNumber: string;
  sessionId?: string | null;
  messageText: string;
  senderUserId: string;
  senderName: string;
}

/**
 * Saves a customer-specific chat message immediately in IndexedDB and queues it in the
 * transactional outbox for PostgreSQL + Zoho CRM synchronization.
 */
export async function createOfflineCustomerChatMessage(input: OfflineCustomerChatInput) {
  const text = input.messageText.trim();
  if (!text) {
    throw new Error('Message text cannot be empty.');
  }

  const msgId = newUuid();
  const ts = nowIso();

  return db.transaction('rw', [db.chatMessages, db.outbox], async () => {
    const pendingVehicleOp = await db.outbox
      .where('entityId')
      .equals(input.vehicleId)
      .and((o) => o.entityType === 'VEHICLE' && o.syncStatus !== 'SYNCED')
      .first();

    await db.chatMessages.put({
      id: msgId,
      sessionId: input.sessionId ?? null,
      vehicleId: input.vehicleId,
      ownerId: input.ownerId,
      registrationNumber: input.registrationNumber,
      senderUserId: input.senderUserId,
      senderName: input.senderName,
      channel: 'CUSTOMER',
      messageText: text,
      syncStatus: 'PENDING',
      crmSyncStatus: 'PENDING',
      crmRecordId: null,
      crmLastError: null,
      crmSyncedAt: null,
      createdAt: ts,
    });

    await db.outbox.put({
      id: newUuid(),
      idempotencyKey: newUuid(),
      entityType: 'CHAT_MESSAGE',
      entityId: msgId,
      operationType: 'CREATE',
      dependsOnId: pendingVehicleOp?.id ?? null,
      payloadVersion: 1,
      payload: {
        id: msgId,
        sessionId: input.sessionId ?? null,
        vehicleId: input.vehicleId,
        ownerId: input.ownerId,
        registrationNumber: input.registrationNumber,
        channel: 'CUSTOMER',
        messageText: text,
        senderUserId: input.senderUserId,
        senderName: input.senderName,
        createdAt: ts,
      },
      syncStatus: 'PENDING',
      retryCount: 0,
      createdAt: ts,
      updatedAt: ts,
    });

    return { id: msgId, createdAt: ts };
  });
}

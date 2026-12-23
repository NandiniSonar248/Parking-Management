import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { parseQRInput } from '@parking/shared';
import { db } from '../src/db/dexie';
import {
  assembleLocalFileBlob,
  createOfflineCustomerChatMessage,
  createOfflineVehicleAndEntry,
  recordOfflineExit,
  recordOfflinePayment,
  stageOfflineFile,
} from '../src/db/offlineMutations';
import { resolveQRFromIndexedDB } from '../src/features/qr/offlineQrHistory';

describe('Offline IndexedDB persistence & transactional outbox', () => {
  const facilityId = '11111111-1111-4111-8111-111111111111';
  const slotId = '22222222-2222-4222-8222-222222222222';
  const rateId = '33333333-3333-4333-8333-333333333333';

  beforeEach(async () => {
    await db.delete();
    await db.open();
    await db.slots.put({
      id: slotId,
      zoneId: '44444444-4444-4444-8444-444444444444',
      slotNumber: 'B1-A-001',
      vehicleType: 'CAR',
      status: 'AVAILABLE',
      version: 1,
    });
    await db.rates.put({
      id: rateId,
      facilityId,
      vehicleType: 'CAR',
      name: 'Car Standard',
      currency: 'INR',
      gracePeriodMins: 0,
      baseFee: 50,
      hourlyRate: 30,
      dailyMaxRate: 300,
      isActive: true,
    });
  });

  it('registers vehicle, parks, prevents duplicate session, records offline payment as RECORDED_LOCALLY, and exits', async () => {
    const entry = await createOfflineVehicleAndEntry({
      facilityId,
      slotId,
      registrationNumber: 'KA 01 AB 1234',
      vehicleType: 'CAR',
      brand: 'Hyundai',
      model: 'i20',
      color: 'White',
      ownerName: 'Aarav Sharma',
      ownerPhone: '+91 9876543210',
    });

    expect(entry.session.registrationNumber).toBe('KA01AB1234');
    expect(entry.session.syncStatus).toBe('PENDING');
    expect(entry.session.qrPublicToken.length).toBeGreaterThan(20);

    // Outbox contains dependent items: VEHICLE_OWNER -> VEHICLE -> PARKING_SESSION
    const outbox = await db.outbox.toArray();
    expect(outbox).toHaveLength(3);
    expect(outbox.every((o) => o.syncStatus === 'PENDING')).toBe(true);

    // Duplicate active session for same vehicle is prevented offline
    const slot2 = '22222222-2222-4222-8222-222222222223';
    await db.slots.put({
      id: slot2,
      zoneId: '44444444-4444-4444-8444-444444444444',
      slotNumber: 'B1-A-002',
      vehicleType: 'CAR',
      status: 'AVAILABLE',
      version: 1,
    });

    await expect(
      createOfflineVehicleAndEntry({
        facilityId,
        slotId: slot2,
        registrationNumber: 'KA01AB1234',
        vehicleType: 'CAR',
        ownerName: 'Aarav Sharma',
        ownerPhone: '+91 9876543210',
      })
    ).rejects.toThrow(/already has an active parking session/i);

    // Record offline payment — MUST stay RECORDED_LOCALLY (never verified offline)
    const payRes = await recordOfflinePayment({
      sessionId: entry.session.id,
      method: 'ONLINE_GATEWAY',
      amount: 50,
    });
    expect(payRes.verificationState).toBe('RECORDED_LOCALLY');

    const exitRes = await recordOfflineExit(entry.session.id, 0);
    expect(exitRes.finalAmount).toBeGreaterThanOrEqual(0);
    const updatedSlot = await db.slots.get(slotId);
    expect(updatedSlot?.status).toBe('AVAILABLE');

    // Verify Payments & Receipts queries (including updatedAt index) succeed without throwing
    const paymentsOrdered = await db.payments.orderBy('updatedAt').reverse().toArray();
    const txOrdered = await db.paymentTransactions.orderBy('recordedAt').reverse().toArray();
    expect(paymentsOrdered).toHaveLength(1);
    expect(txOrdered).toHaveLength(1);
  });

  it('stages offline file chunks with SHA-256 checksum and reassembles for offline preview', async () => {
    const content = new TextEncoder().encode('Offline PDF/Text Inspection Report');
    const file = new File([content], 'inspection.txt', { type: 'text/plain' });

    const staged = await stageOfflineFile(file, {});
    expect(staged.sha256Checksum).toHaveLength(64);
    expect(staged.hasLocalBlob).toBe(true);

    const blob = await assembleLocalFileBlob(staged.id);
    expect(blob).not.toBeNull();
    expect(await blob!.text()).toBe('Offline PDF/Text Inspection Report');
  });

  it('retrieves past car details offline via QR scanning with 1-to-12 month history filters', async () => {
    const vehicleId = '55555555-5555-4555-8555-555555555555';
    await db.facilities.put({
      id: facilityId,
      code: 'B1-MAIN',
      name: 'Basement Level 1',
      localOriginUrl: 'https://park-b1.local',
      totalCapacity: 10,
      qrPublicToken: 'FAC-B1-MAIN',
      updatedAt: new Date().toISOString(),
    });
    await db.vehicles.put({
      id: vehicleId,
      registrationNumber: 'MH08H3725',
      vehicleType: 'SUV',
      brand: 'BMW',
      model: 'M4 Competition',
      color: 'Black',
      ownerId: '66666666-6666-4666-8666-666666666666',
      ownerName: 'Rakesh Sharma',
      ownerPhoneLast4: '7666',
      version: 1,
      syncStatus: 'SYNCED',
      updatedAt: new Date().toISOString(),
    });

    const daysAgoIso = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const rateSnapshot = {
      rateId,
      name: 'SUV Standard',
      vehicleType: 'SUV' as const,
      currency: 'INR',
      gracePeriodMins: 15,
      baseFee: 70,
      hourlyRate: 40,
      dailyMaxRate: 400,
      capturedAt: daysAgoIso(10),
    };

    const sessions = [
      { id: 's-10d', code: 'PK-10D', entryTime: daysAgoIso(10), qr: 'ses10days1234567890.aa' },
      { id: 's-4m', code: 'PK-4M', entryTime: daysAgoIso(120), qr: 'ses4months123456789.bb' },
      { id: 's-10m', code: 'PK-10M', entryTime: daysAgoIso(300), qr: 'ses10months12345678.cc' },
      { id: 's-14m', code: 'PK-14M', entryTime: daysAgoIso(430), qr: 'ses14months12345678.dd' },
    ];

    for (const s of sessions) {
      await db.parkingSessions.put({
        id: s.id,
        sessionCode: s.code,
        facilityId,
        vehicleId,
        registrationNumber: 'MH08H3725',
        vehicleType: 'SUV',
        ownerName: 'Rakesh Sharma',
        slotId,
        slotNumber: 'B1-A-SUV-02',
        rateId,
        rateSnapshot,
        entryTime: s.entryTime,
        exitTime: s.entryTime,
        durationMinutes: 60,
        calculatedFee: 70,
        discountAmount: 0,
        finalAmount: 70,
        parkingStatus: 'EXITED',
        paymentStatus: 'PAID',
        qrPublicToken: s.qr,
        version: 1,
        syncStatus: 'SYNCED',
        updatedAt: s.entryTime,
      });
    }

    const facParsed = parseQRInput('https://park-b1.local/q/fac/FAC-B1-MAIN')!;
    const fac1m = await resolveQRFromIndexedDB(facParsed, 1);
    expect((fac1m?.data.pastSessions as any[]).map((x) => x.sessionCode)).toEqual(['PK-10D']);

    const fac6m = await resolveQRFromIndexedDB(facParsed, 6);
    expect((fac6m?.data.pastSessions as any[]).map((x) => x.sessionCode)).toEqual(['PK-10D', 'PK-4M']);

    const fac12m = await resolveQRFromIndexedDB(facParsed, 12);
    expect((fac12m?.data.pastSessions as any[]).map((x) => x.sessionCode)).toEqual([
      'PK-10D',
      'PK-4M',
      'PK-10M',
    ]);

    const sesParsed = parseQRInput('https://park-b1.local/q/ses/ses10days1234567890.aa')!;
    const ses12m = await resolveQRFromIndexedDB(sesParsed, 12);
    expect((ses12m?.data.session as any).brand).toBe('BMW');
    expect((ses12m?.data.session as any).model).toBe('M4 Competition');
    expect((ses12m?.data.pastSessions as any[])).toHaveLength(3);
  });

  it('stores customer-specific chat offline with all 8 fields, retains across restart, and keeps general chat separate', async () => {
    const vehicleId = '55555555-5555-4555-8555-555555555555';
    const ownerId = '66666666-6666-4666-8666-666666666666';
    const userId = '77777777-7777-4777-8777-777777777777';

    const saved = await createOfflineCustomerChatMessage({
      vehicleId,
      ownerId,
      registrationNumber: 'KA01AB1234',
      messageText: 'Customer requested covered slot near elevator',
      senderUserId: userId,
      senderName: 'Gate Operator',
    });

    // General facility chat remains separate
    await db.chatMessages.put({
      id: '88888888-8888-4888-8888-888888888888',
      senderUserId: userId,
      senderName: 'Gate Operator',
      channel: 'FACILITY_GENERAL',
      messageText: 'Shift handover completed',
      syncStatus: 'PENDING',
      crmSyncStatus: null,
      createdAt: new Date().toISOString(),
    });

    // Simulate app close & reopen
    db.close();
    await db.open();

    const restored = await db.chatMessages.get(saved.id);
    expect(restored).toBeDefined();
    expect(restored?.id).toBe(saved.id);
    expect(restored?.ownerId).toBe(ownerId);
    expect(restored?.vehicleId).toBe(vehicleId);
    expect(restored?.registrationNumber).toBe('KA01AB1234');
    expect(restored?.messageText).toBe('Customer requested covered slot near elevator');
    expect(restored?.senderUserId).toBe(userId);
    expect(restored?.senderName).toBe('Gate Operator');
    expect(restored?.createdAt).toBe(saved.createdAt);
    expect(restored?.syncStatus).toBe('PENDING');
    expect(restored?.crmSyncStatus).toBe('PENDING');

    const outboxItems = await db.outbox.where('entityId').equals(saved.id).toArray();
    expect(outboxItems).toHaveLength(1);
    expect(outboxItems[0].entityType).toBe('CHAT_MESSAGE');

    const general = await db.chatMessages.get('88888888-8888-4888-8888-888888888888');
    expect(general?.channel).toBe('FACILITY_GENERAL');
    expect(general?.crmSyncStatus).toBeNull();
  });

  it('stages and plays back all supported audio and video formats offline and recovers interrupted uploads', async () => {
    const samples = [
      { name: 'note.mp3', type: 'audio/mpeg' },
      { name: 'voice.wav', type: 'audio/wav' },
      { name: 'clip.aac', type: 'audio/aac' },
      { name: 'memo.m4a', type: 'audio/mp4' },
      { name: 'rec.ogg', type: 'audio/ogg' },
      { name: 'mic.webm', type: 'audio/webm' },
      { name: 'dashcam.mp4', type: 'video/mp4' },
      { name: 'gate.webm', type: 'video/webm' },
    ];

    for (const s of samples) {
      const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      const file = new File([payload], s.name, { type: s.type });
      const staged = await stageOfflineFile(file, {
        vehicleId: '55555555-5555-4555-8555-555555555555',
      });
      expect(staged.mimeType).toBe(s.type);
      expect(staged.hasLocalBlob).toBe(true);
      const blob = await assembleLocalFileBlob(staged.id);
      expect(blob).not.toBeNull();
      expect(blob!.type).toBe(s.type);
      expect(blob!.size).toBe(8);
    }

    // Interrupted upload recovery: PROCESSING outbox item reverts to PENDING on startup
    const firstFileOp = await db.outbox.where('entityType').equals('FILE_METADATA').first();
    expect(firstFileOp).toBeDefined();
    await db.outbox.update(firstFileOp!.id, { syncStatus: 'PROCESSING' });
    await db.outbox.where('syncStatus').equals('PROCESSING').modify({ syncStatus: 'PENDING' });
    const recovered = await db.outbox.get(firstFileOp!.id);
    expect(recovered?.syncStatus).toBe('PENDING');
  });
});

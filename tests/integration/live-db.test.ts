import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';

dotenv.config();

const runLiveDb = process.env.RUN_DB_INTEGRATION === '1';

describe.skipIf(!runLiveDb)('Live PostgreSQL End-to-End Integration Scenarios', () => {
  let app: any;
  let accessToken = '';
  let facilityId = '';
  let carSlotId = '';
  let carSlot2Id = '';
  let sessionId = '';
  let sessionQrToken = '';

  let deviceCode = 'GATE-PC-01';
  let deviceSecret = '';
  let userPassword = '';

  beforeAll(async () => {
    deviceCode = process.env.SEED_DEVICE_CODE || 'GATE-PC-01';
    deviceSecret = process.env.SEED_DEVICE_SECRET || '';
    userPassword = process.env.SEED_OPERATOR_PASSWORD || process.env.SEED_DEFAULT_USER_PASSWORD || '';
    const { createLocalApp } = await import('../../apps/local-server/src/app.js');
    app = createLocalApp();

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .set('x-device-code', deviceCode)
      .set('x-device-secret', deviceSecret)
      .send({ username: 'operator', password: userPassword, deviceCode });

    expect(loginRes.status).toBe(200);
    accessToken = loginRes.body.accessToken;

    const overview = await request(app)
      .get('/api/v1/facilities/overview')
      .set('x-device-code', deviceCode)
      .set('x-device-secret', deviceSecret)
      .set('authorization', `Bearer ${accessToken}`);

    expect(overview.status).toBe(200);
    facilityId = overview.body.facility.id;
    const carSlots = overview.body.facility.zones[0].slots.filter(
      (s: any) => s.vehicleType === 'CAR' && s.status === 'AVAILABLE'
    );
    carSlotId = carSlots[0].id;
    carSlot2Id = carSlots[1].id;
  });

  it('resolves permanent facility QR without internet and without PII', async () => {
    const res = await request(app).get('/api/v1/qr/facility/FAC-B1-MAIN');
    expect(res.status).toBe(200);
    expect(res.body.facility.code).toBe('B1-MAIN');
  });

  it('creates vehicle entry, prevents duplicate submission/active session, resolves session QR, records offline payment, and exits', async () => {
    const idempotencyKey = crypto.randomUUID();
    const plate = `KA01TEST${Math.floor(100 + Math.random() * 899)}`;

    const entryRes = await request(app)
      .post('/api/v1/sessions/entry')
      .set('x-device-code', deviceCode)
      .set('x-device-secret', deviceSecret)
      .set('authorization', `Bearer ${accessToken}`)
      .send({
        idempotencyKey,
        facilityId,
        slotId: carSlotId,
        vehicle: {
          registrationNumber: plate,
          vehicleType: 'CAR',
          brand: 'Tata',
          model: 'Nexon',
          color: 'Blue',
          owner: { fullName: 'Test Driver', phone: '+91 9988776655' },
        },
      });

    expect(entryRes.status).toBe(201);
    sessionId = entryRes.body.session.id;
    sessionQrToken = entryRes.body.session.qrIdentifier.publicToken;

    // Duplicate idempotencyKey deduplicates safely
    const dupIdem = await request(app)
      .post('/api/v1/sessions/entry')
      .set('x-device-code', deviceCode)
      .set('x-device-secret', deviceSecret)
      .set('authorization', `Bearer ${accessToken}`)
      .send({ idempotencyKey, facilityId, slotId: carSlotId });
    expect(dupIdem.status).toBe(200);
    expect(dupIdem.body.deduplicated).toBe(true);

    // Second active session for same vehicle is rejected with 409
    const dupActive = await request(app)
      .post('/api/v1/sessions/entry')
      .set('x-device-code', deviceCode)
      .set('x-device-secret', deviceSecret)
      .set('authorization', `Bearer ${accessToken}`)
      .send({
        idempotencyKey: crypto.randomUUID(),
        facilityId,
        slotId: carSlot2Id,
        vehicleId: entryRes.body.session.vehicleId,
      });
    expect(dupActive.status).toBe(409);

    // Session QR resolves for authenticated user
    const qrRes = await request(app)
      .get(`/api/v1/qr/session/${encodeURIComponent(sessionQrToken)}`)
      .set('x-device-code', deviceCode)
      .set('x-device-secret', deviceSecret)
      .set('authorization', `Bearer ${accessToken}`);
    expect(qrRes.status).toBe(200);
    expect(qrRes.body.session.registrationNumber).toBe(plate);

    // Record offline payment (never marked VERIFIED automatically)
    const payRes = await request(app)
      .post('/api/v1/payments')
      .set('x-device-code', deviceCode)
      .set('x-device-secret', deviceSecret)
      .set('authorization', `Bearer ${accessToken}`)
      .send({
        idempotencyKey: crypto.randomUUID(),
        sessionId,
        method: 'ONLINE_GATEWAY',
        amount: 50,
        recordedOffline: true,
      });
    expect(payRes.status).toBe(201);
    expect(payRes.body.transaction.verificationState).toBe('RECORDED_LOCALLY');

    // Exit vehicle
    const exitRes = await request(app)
      .post(`/api/v1/sessions/${sessionId}/exit`)
      .set('x-device-code', deviceCode)
      .set('x-device-secret', deviceSecret)
      .set('authorization', `Bearer ${accessToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), discountAmount: 0 });
    expect(exitRes.status).toBe(200);
    expect(exitRes.body.session.parkingStatus).toBe('EXITED');
  });
});

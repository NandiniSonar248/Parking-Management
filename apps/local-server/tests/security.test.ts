import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';

beforeAll(() => {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = 'postgresql://postgres:test@127.0.0.1:5432/parking_local?schema=public';
  process.env.JWT_ACCESS_SECRET = 'test_jwt_secret_must_be_at_least_32_characters_long';
  process.env.ENCRYPTION_MASTER_KEY = 'a'.repeat(64);
  process.env.BLIND_INDEX_KEY = 'b'.repeat(64);
  process.env.LOCAL_STORAGE_PATH = './storage-data/test-local';
});

describe('Local server security primitives & guards', () => {
  it('encrypts and decrypts PII with AES-256-GCM and computes deterministic blind index', async () => {
    const { encryptPII, decryptPII, computeBlindIndex } = await import('../src/security/crypto.js');
    const phone = '+91 98765 43210';
    const cipher1 = encryptPII(phone);
    const cipher2 = encryptPII(phone);

    expect(cipher1).not.toBe(phone);
    expect(cipher1).not.toBe(cipher2); // Random IV per encryption
    expect(decryptPII(cipher1)).toBe(phone);
    expect(decryptPII(cipher2)).toBe(phone);

    expect(computeBlindIndex(phone)).toBe(computeBlindIndex('+919876543210'));
  });

  it('rejects requests missing device credentials with 401', async () => {
    const { createLocalApp } = await import('../src/app.js');
    const app = createLocalApp();

    const res = await request(app).get('/api/v1/vehicles');
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('DEVICE_AUTH_REQUIRED');
  });

  it('rejects session QR inspection without device/user auth', async () => {
    const { createLocalApp } = await import('../src/app.js');
    const app = createLocalApp();

    const res = await request(app).get('/api/v1/qr/session/some-opaque-token.ab');
    expect(res.status).toBe(401);
  });
});

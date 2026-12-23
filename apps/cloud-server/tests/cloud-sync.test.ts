import crypto from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';

beforeAll(() => {
  process.env.NODE_ENV = 'test';
  process.env.CLOUD_DATABASE_URL = 'postgresql://postgres:test@127.0.0.1:5432/parking_cloud?schema=public';
  process.env.CLOUD_FACILITY_API_KEY = 'test_cloud_facility_api_key_12345';
  process.env.CLOUD_STORAGE_PATH = './storage-data/test-cloud';
});

describe('Cloud sync server security and file integrity', () => {
  it('rejects sync ingest without valid facility API key', async () => {
    const { createCloudApp } = await import('../src/app.js');
    const app = createCloudApp();

    const res = await request(app)
      .post('/api/v1/cloud-sync/ingest')
      .send({ facilityId: crypto.randomUUID(), facilityCode: 'B1-MAIN', batchId: crypto.randomUUID(), operations: [] });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('UNAUTHORIZED_FACILITY');
  });

  it('rejects uploaded file when SHA-256 checksum mismatches and accepts matching checksum', async () => {
    const { createCloudApp } = await import('../src/app.js');
    const app = createCloudApp();

    const payload = Buffer.from('cloud-sync-verified-payload');
    const actualSha = crypto.createHash('sha256').update(payload).digest('hex');

    const badRes = await request(app)
      .post('/api/v1/cloud-sync/files')
      .set('x-facility-api-key', 'test_cloud_facility_api_key_12345')
      .set('x-sha256', '0'.repeat(64))
      .set('content-type', 'application/octet-stream')
      .send(payload);
    expect(badRes.status).toBe(422);
    expect(badRes.body.error).toBe('CHECKSUM_MISMATCH');

    const okRes = await request(app)
      .post('/api/v1/cloud-sync/files')
      .set('x-facility-api-key', 'test_cloud_facility_api_key_12345')
      .set('x-file-id', crypto.randomUUID())
      .set('x-object-key', 'test/cloud-sample.bin')
      .set('x-sha256', actualSha)
      .set('content-type', 'application/octet-stream')
      .send(payload);
    expect(okRes.status).toBe(201);
    expect(okRes.body.stored).toBe(true);
    expect(okRes.body.sha256).toBe(actualSha);
  });
});

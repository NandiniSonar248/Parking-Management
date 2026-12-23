import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALLOWED_FILE_EXTENSIONS, ALLOWED_MIME_TYPES, chatMessageSchema } from '@parking/shared';
import { syncChat, syncAttachment } from '../src/modules/crm/related.js';

describe('Customer Chat & Media Zoho CRM integration', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.ZOHO_CRM_ENABLED = 'true';
    process.env.ZOHO_DC = 'in';
    process.env.ZOHO_CLIENT_ID = 'test_client';
    process.env.ZOHO_CLIENT_SECRET = 'test_secret';
    process.env.ZOHO_REFRESH_TOKEN = 'test_refresh';
    process.env.ZOHO_INCLUDE_CONTACT_DETAILS = 'false';
    process.env.ZOHO_MODULE_CHAT = 'Notes';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('validates all required audio and video extensions and MIME types', () => {
    for (const ext of ['mp3', 'wav', 'aac', 'm4a', 'ogg', 'mp4', 'webm']) {
      expect(ALLOWED_FILE_EXTENSIONS).toContain(ext);
    }
    for (const mime of [
      'audio/mpeg',
      'audio/wav',
      'audio/aac',
      'audio/mp4',
      'audio/ogg',
      'audio/webm',
      'video/mp4',
      'video/webm',
    ]) {
      expect(ALLOWED_MIME_TYPES).toContain(mime);
    }

    const parsed = chatMessageSchema.parse({
      vehicleId: '11111111-1111-4111-8111-111111111111',
      ownerId: '22222222-2222-4222-8222-222222222222',
      registrationNumber: 'KA01AB1234',
      channel: 'CUSTOMER',
      messageText: 'Hello customer',
      createdAt: new Date().toISOString(),
    });
    expect(parsed.channel).toBe('CUSTOMER');
  });

  it('syncs customer chat without duplicating Notes when Message_ID already exists in CRM, and skips general chat', async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('oauth/v2/token')) {
        return new Response(
          JSON.stringify({ access_token: 'tok_1', expires_in: 3600, api_domain: 'https://www.zohoapis.in' }),
          { status: 200 }
        );
      }
      if (u.includes('Customers/upsert')) {
        return new Response(
          JSON.stringify({ data: [{ status: 'success', details: { id: '1416754000000697003' } }] }),
          { status: 200 }
        );
      }
      if (u.includes('Customers/1416754000000697003/Notes') && !u.includes('per_page')) {
        return new Response(
          JSON.stringify({ data: [{ status: 'success', details: { id: 'note_999' } }] }),
          { status: 200 }
        );
      }
      // Existing note lookup returns the same message ID on retry
      return new Response(
        JSON.stringify({ data: [{ id: 'note_existing', Note_Title: 'Customer Chat [KA01AB1234] (msg-1)' }] }),
        { status: 200 }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const updateMock = vi.fn(async () => ({}));
    const mockDb = {
      vehicleOwner: {
        findUnique: vi.fn(async () => ({
          id: 'owner-1',
          fullName: 'Rakesh Sharma',
          phoneEncrypted: 'enc',
          deletedAt: null,
          vehicles: [{ registrationNumber: 'KA01AB1234' }],
        })),
      },
      chatMessage: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === 'msg-general'
            ? {
                id: 'msg-general',
                channel: 'FACILITY_GENERAL',
                messageText: 'Shift note',
                senderUserId: 'u-1',
                sender: { id: 'u-1', fullName: 'Op' },
                createdAt: new Date(),
                vehicle: null,
                owner: null,
                session: null,
              }
            : {
                id: 'msg-1',
                channel: 'CUSTOMER',
                messageText: 'Parked in B1-01',
                senderUserId: 'u-1',
                sender: { id: 'u-1', fullName: 'Op' },
                vehicleId: 'veh-1',
                ownerId: 'owner-1',
                registrationNumber: 'KA01AB1234',
                createdAt: new Date('2026-12-23T10:00:00Z'),
                vehicle: { id: 'veh-1', ownerId: 'owner-1', registrationNumber: 'KA01AB1234', deletedAt: null },
                owner: { id: 'owner-1' },
                session: null,
              }
        ),
        update: updateMock,
      },
    } as any;

    // General facility chat must NOT sync to CRM
    const genRes = await syncChat(mockDb, 'msg-general', 'owner-1', async () => {});
    expect(genRes).toBeNull();

    // Customer chat deduplicates against existing Note_Title containing msg-1
    const crmId = await syncChat(mockDb, 'msg-1', 'owner-1', async () => {});
    expect(crmId).toBe('note_existing');
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'msg-1' },
        data: expect.objectContaining({ crmSyncStatus: 'SYNCED', crmRecordId: 'note_existing' }),
      })
    );
  });

  it('attaches files > 20 MB as secure cloud file reference Notes in CRM instead of failing', async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('oauth/v2/token')) {
        return new Response(
          JSON.stringify({ access_token: 'tok_1', expires_in: 3600, api_domain: 'https://www.zohoapis.in' }),
          { status: 200 }
        );
      }
      if (u.includes('Customers/upsert')) {
        return new Response(
          JSON.stringify({ data: [{ status: 'success', details: { id: '1416754000000697003' } }] }),
          { status: 200 }
        );
      }
      if (u.includes('per_page')) {
        return new Response(null, { status: 204 });
      }
      return new Response(
        JSON.stringify({ data: [{ status: 'success', details: { id: 'note_ref_1' } }] }),
        { status: 200 }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const mockDb = {
      vehicleOwner: {
        findUnique: vi.fn(async () => ({
          id: 'owner-1',
          fullName: 'Rakesh Sharma',
          phoneEncrypted: 'enc',
          deletedAt: null,
          vehicles: [{ registrationNumber: 'KA01AB1234' }],
        })),
      },
      fileMetadata: {
        findUnique: vi.fn(async () => ({
          id: 'file-big-1',
          originalName: 'dashcam_large.mp4',
          detectedMimeType: 'video/mp4',
          sizeBytes: BigInt(55_000_000), // 55 MB (> 20 MB CRM attachment cap, < 250 MB app cap)
          sha256Checksum: 'a'.repeat(64),
          uploadStatus: 'STORED_LOCAL',
          vehicleId: 'veh-1',
          sessionId: null,
          deletedAt: null,
          vehicle: { id: 'veh-1', ownerId: 'owner-1', registrationNumber: 'KA01AB1234', deletedAt: null },
          session: null,
        })),
      },
    } as any;

    const noteId = await syncAttachment(mockDb, 'file-big-1', 'owner-1', async () => {});
    expect(noteId).toBe('note_ref_1');
  });
});

import type { PrismaClient } from '@parking/database';
import { getObjectStorage } from '../../storage/objectStorage.js';
import { syncCustomer, syncVehicleBestEffort } from './records.js';
import { getZohoChatModule, isZohoCrmEnabled, zohoGet, zohoPost } from './zoho.js';

interface ZohoNotesResponse {
  data?: Array<{
    id?: string;
    Note_Title?: string;
  }>;
}

async function findExistingNoteByMarker(customerCrmId: string, marker: string): Promise<string | null> {
  try {
    const existing = await zohoGet<ZohoNotesResponse>(
      `Customers/${customerCrmId}/Notes?fields=id,Note_Title&per_page=200`
    );
    const match = existing?.data?.find((n) => n.Note_Title?.includes(marker));
    return match?.id ?? null;
  } catch {
    return null;
  }
}

// Call once per unsent source ID. The worker must persist the returned CRM ID.
export async function syncChat(
  db: PrismaClient,
  id: string,
  ownerId: string,
  beforeSend: () => Promise<void>
): Promise<string | null> {
  if (!isZohoCrmEnabled()) return null;

  const m = await db.chatMessage.findUnique({
    where: { id },
    include: {
      sender: { select: { id: true, fullName: true } },
      vehicle: { include: { owner: true } },
      owner: true,
      session: { include: { vehicle: { include: { owner: true } } } },
    },
  });

  if (!m || m.channel !== 'CUSTOMER' || !m.messageText.trim()) return null;
  if (m.session?.deletedAt) return null;

  const resolvedVehicle = m.vehicle ?? m.session?.vehicle ?? null;
  if (resolvedVehicle?.deletedAt) return null;

  const resolvedOwnerId = m.ownerId ?? resolvedVehicle?.ownerId ?? null;
  if (!resolvedOwnerId) return null;
  if (resolvedOwnerId !== ownerId) throw new Error('Owner changed');

  const resolvedVehicleId = m.vehicleId ?? resolvedVehicle?.id ?? null;
  const regNo = m.registrationNumber ?? resolvedVehicle?.registrationNumber ?? '';

  await db.chatMessage.update({
    where: { id: m.id },
    data: { crmSyncStatus: 'SYNCING', crmLastError: null },
  });

  const customerCrmId = await syncCustomer(db, resolvedOwnerId);
  if (!customerCrmId) return null;

  const chatModule = getZohoChatModule();
  await beforeSend();

  let crmRecordId: string;

  if (chatModule !== 'Notes') {
    const vehicleCrmId = resolvedVehicleId
      ? await syncVehicleBestEffort(db, resolvedVehicleId, customerCrmId)
      : null;

    const recordPayload: Record<string, unknown> = {
      Name: `Chat ${regNo || resolvedOwnerId.slice(0, 8)} - ${m.id.slice(0, 8)}`,
      Message_ID: m.id,
      Vehicle_Owner_ID: resolvedOwnerId,
      Vehicle_ID: resolvedVehicleId,
      Registration_Number: regNo || null,
      Message_Text: m.messageText,
      Sender_User_ID: m.senderUserId,
      Sender_Name: m.sender.fullName,
      Created_At: m.createdAt.toISOString(),
      Customer: { id: customerCrmId },
    };

    if (vehicleCrmId) {
      recordPayload.Vehicle = { id: vehicleCrmId };
    }

    crmRecordId = await zohoPost(`${chatModule}/upsert`, {
      data: [recordPayload],
      duplicate_check_fields: ['Message_ID'],
      trigger: [],
    });
  } else {
    // Reuse existing Customers/{id}/Notes module with Message_ID deduplication
    const existingNoteId = await findExistingNoteByMarker(customerCrmId, m.id);
    if (existingNoteId) {
      crmRecordId = existingNoteId;
    } else {
      const noteTitle = `Customer Chat [${regNo || 'Vehicle'}] (${m.id})`;
      const noteLines = [
        `Message ID: ${m.id}`,
        `Vehicle Owner ID: ${resolvedOwnerId}`,
        `Vehicle ID: ${resolvedVehicleId ?? 'N/A'}`,
        `Registration Number: ${regNo || 'N/A'}`,
        `Sender: ${m.sender.fullName} (${m.senderUserId})`,
        `Created At: ${m.createdAt.toISOString()}`,
        '',
        m.messageText,
      ];
      crmRecordId = await zohoPost(`Customers/${customerCrmId}/Notes`, {
        data: [
          {
            Note_Title: noteTitle,
            Note_Content: noteLines.join('\n'),
          },
        ],
      });
    }
  }

  await db.chatMessage.update({
    where: { id: m.id },
    data: {
      crmSyncStatus: 'SYNCED',
      crmRecordId,
      crmLastError: null,
      crmSyncedAt: new Date(),
    },
  });

  return crmRecordId;
}

export async function syncAttachment(
  db: PrismaClient,
  id: string,
  ownerId: string,
  beforeSend: () => Promise<void>
): Promise<string | null> {
  if (!isZohoCrmEnabled()) return null;

  const f = await db.fileMetadata.findUnique({
    where: { id },
    include: { vehicle: true, session: { include: { vehicle: true } } },
  });
  if (!f || f.deletedAt || f.session?.deletedAt) return null;
  if (!['STORED_LOCAL', 'SYNCING_CLOUD', 'SYNCED_CLOUD'].includes(f.uploadStatus)) return null;
  if (f.vehicleId && f.session && f.vehicleId !== f.session.vehicleId) {
    throw new Error('Conflicting file links');
  }

  const vehicle = f.vehicle ?? f.session?.vehicle;
  if (!vehicle || vehicle.deletedAt) return null;
  if (vehicle.ownerId !== ownerId) throw new Error('Owner changed');

  const customerCrmId = await syncCustomer(db, vehicle.ownerId);
  if (!customerCrmId) return null;

  // Zoho CRM Attachments API has a 20 MB per-file limit.
  // Files <= 20 MB are uploaded directly as CRM attachments; larger files (up to 250 MB)
  // are linked via a deduplicated secure cloud/server file reference note.
  const attachmentLimit = 20_000_000;
  if (f.sizeBytes > BigInt(attachmentLimit)) {
    const existingNoteId = await findExistingNoteByMarker(customerCrmId, f.id);
    if (existingNoteId) return existingNoteId;

    await beforeSend();
    const baseUrl = (process.env.LOCAL_ORIGIN_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
    const noteLines = [
      `Media File Reference ID: ${f.id}`,
      `Original Name: ${f.originalName}`,
      `MIME Type: ${f.detectedMimeType}`,
      `Size Bytes: ${f.sizeBytes.toString()}`,
      `SHA-256: ${f.sha256Checksum}`,
      `Vehicle: ${vehicle.registrationNumber} (${vehicle.id})`,
      `Session ID: ${f.sessionId ?? 'N/A'}`,
      `Secure File Endpoint: ${baseUrl}/api/v1/files/${f.id}/content`,
    ];
    return zohoPost(`Customers/${customerCrmId}/Notes`, {
      data: [
        {
          Note_Title: `Media Reference [${vehicle.registrationNumber}] (${f.id})`,
          Note_Content: noteLines.join('\n'),
        },
      ],
    });
  }

  const storage = getObjectStorage();
  const { stream } = await storage.getObjectStream(f.bucketName, f.objectKey);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = new Uint8Array(chunk);
    size += bytes.length;
    if (size > attachmentLimit) throw new Error('File exceeds upload limit');
    chunks.push(bytes);
  }
  if (BigInt(size) !== f.sizeBytes) throw new Error('File size mismatch');

  const body = new FormData();
  const blob = new Blob([new Uint8Array(Buffer.concat(chunks))], {
    type: f.detectedMimeType,
  });
  body.append('file', blob, f.originalName);
  await beforeSend();
  return zohoPost(`Customers/${customerCrmId}/Attachments`, body);
}

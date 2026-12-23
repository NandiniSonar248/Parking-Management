import type { PrismaClient } from '@parking/database';
import { getObjectStorage } from '../../storage/objectStorage.js';
import { syncCustomer } from './records.js';
import { zohoPost } from './zoho.js';

// Call once per unsent source ID. The worker must persist the returned CRM ID.
export async function syncChat(db: PrismaClient, id: string, ownerId: string, beforeSend: () => Promise<void>) {
  if (process.env.ZOHO_CRM_ENABLED !== 'true') return null;
  const m = await db.chatMessage.findUnique({
    where: { id },
    include: { session: { include: { vehicle: true } } }
  });
  if (!m?.session || m.session.deletedAt || m.session.vehicle.deletedAt ||
      m.channel !== 'CUSTOMER' || !m.messageText.trim()) return null;

  if (m.session.vehicle.ownerId !== ownerId) throw new Error('Owner changed');
  const customer = await syncCustomer(db, m.session.vehicle.ownerId);
  if (!customer) return null;
  await beforeSend();
  return zohoPost('Customers/' + customer + '/Notes', {
    data: [{
      Note_Title: 'Customer chat ' + m.id,
      Note_Content: m.messageText
    }]
  });
}

export async function syncAttachment(db: PrismaClient, id: string, ownerId: string, beforeSend: () => Promise<void>) {
  if (process.env.ZOHO_CRM_ENABLED !== 'true') return null;
  const f = await db.fileMetadata.findUnique({
    where: { id },
    include: { vehicle: true, session: { include: { vehicle: true } } }
  });
  if (!f || f.deletedAt || f.session?.deletedAt) return null;
  if (!['STORED_LOCAL', 'SYNCING_CLOUD', 'SYNCED_CLOUD'].includes(f.uploadStatus))
    return null;
  if (f.vehicleId && f.session && f.vehicleId !== f.session.vehicleId)
    throw new Error('Conflicting file links');
  const vehicle = f.vehicle ?? f.session?.vehicle;
  if (!vehicle || vehicle.deletedAt) return null;

  // Local memory limit for this first version. Keep larger files for review.
  const limit = 20_000_000;
  if (f.sizeBytes > BigInt(limit)) throw new Error('File exceeds upload limit');
  if (vehicle.ownerId !== ownerId) throw new Error('Owner changed');
  const customer = await syncCustomer(db, vehicle.ownerId);
  if (!customer) return null;

  const storage = getObjectStorage();
  const { stream } = await storage.getObjectStream(f.bucketName, f.objectKey);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = new Uint8Array(chunk);
    size += bytes.length;
    if (size > limit) throw new Error('File exceeds upload limit');
    chunks.push(bytes);
  }
  if (BigInt(size) !== f.sizeBytes) throw new Error('File size mismatch');
  const body = new FormData();
  const blob = new Blob([new Uint8Array(Buffer.concat(chunks))], {
    type: f.detectedMimeType
  });
  body.append('file', blob, f.originalName);
  await beforeSend();
  return zohoPost('Customers/' + customer + '/Attachments', body);
}

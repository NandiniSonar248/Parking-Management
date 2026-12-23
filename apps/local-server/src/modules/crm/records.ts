import type { PrismaClient } from '@parking/database';
import { decryptPII } from '../../security/crypto.js';
import { isZohoCrmEnabled, zohoPost } from './zoho.js';

// Synchronize customer information with Zoho CRM
export async function syncCustomer(
  db: Pick<PrismaClient, 'vehicleOwner'>,
  ownerId: string
): Promise<string | null> {
  if (!isZohoCrmEnabled()) {
    return null;
  }

  if (!ownerId?.trim()) {
    throw new Error('Missing owner ID');
  }

  // Fetch customer details from PostgreSQL
  const owner = await db.vehicleOwner.findUnique({
    where: { id: ownerId },
    select: {
      id: true,
      fullName: true,
      phoneEncrypted: true,
      deletedAt: true,
      vehicles: {
        where: { deletedAt: null },
        select: { registrationNumber: true },
        orderBy: { registrationNumber: 'asc' },
      },
    },
  });

  // Skip missing or deleted customers
  if (!owner || owner.deletedAt) {
    return null;
  }

  if (!owner.fullName.trim()) {
    throw new Error('Missing customer name');
  }

  // Collect all registration numbers
  const registrationNumbers = owner.vehicles
    .map((vehicle) => vehicle.registrationNumber)
    .join('\n');

  // Map database fields to Zoho CRM fields
  const fields: Record<string, string | null> = {
    Customer_Source_ID: owner.id,
    Name: owner.fullName.trim(),
    Registration_Number: registrationNumbers || null,
  };

  // Decrypt and include customer contact number
  if (process.env.ZOHO_INCLUDE_CONTACT_DETAILS === 'true') {
    fields.Contact_Number = decryptPII(owner.phoneEncrypted);
  }

  // Create or update the existing CRM customer (prevents duplicates via Customer_Source_ID)
  const crmRecordId = await zohoPost('Customers/upsert', {
    data: [fields],
    duplicate_check_fields: ['Customer_Source_ID'],
    trigger: [],
  });

  return crmRecordId;
}

/**
 * Best-effort upsert of a Vehicle record in Zoho CRM Vehicles module (if configured/compatible).
 * Returns the CRM Vehicle record ID or null if Vehicles module fields are not configured.
 */
export async function syncVehicleBestEffort(
  db: Pick<PrismaClient, 'vehicle'>,
  vehicleId: string,
  customerCrmId?: string | null
): Promise<string | null> {
  if (!isZohoCrmEnabled() || process.env.ZOHO_SYNC_VEHICLE_MODULE !== 'true') {
    return null;
  }

  const vehicle = await db.vehicle.findUnique({
    where: { id: vehicleId },
    select: {
      id: true,
      registrationNumber: true,
      vehicleType: true,
      brand: true,
      model: true,
      color: true,
      deletedAt: true,
    },
  });

  if (!vehicle || vehicle.deletedAt) {
    return null;
  }

  try {
    const fields: Record<string, unknown> = {
      Name: vehicle.registrationNumber,
      Registration_Number: vehicle.registrationNumber,
      Vehicle_Source_ID: vehicle.id,
      Vehicle_Type: vehicle.vehicleType,
      Brand: vehicle.brand ?? undefined,
      Model: vehicle.model ?? undefined,
      Color: vehicle.color ?? undefined,
    };
    if (customerCrmId) {
      fields.Customer = { id: customerCrmId };
    }
    return await zohoPost('Vehicles/upsert', {
      data: [fields],
      duplicate_check_fields: ['Vehicle_Source_ID'],
      trigger: [],
    });
  } catch {
    return null;
  }
}

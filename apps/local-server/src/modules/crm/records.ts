import type { PrismaClient } from '@parking/database';
import { decryptPII } from '../../security/crypto.js';
import { zohoPost } from './zoho.js';

// Synchronize customer information with Zoho CRM
export async function syncCustomer(
  db: Pick<PrismaClient, 'vehicleOwner'>,
  ownerId: string
): Promise<string | null> {

  // Check whether CRM synchronization is enabled
  if (process.env.ZOHO_CRM_ENABLED !== 'true') {
    return null;
  }

  if (!ownerId?.trim()) {
    throw new Error('Missing owner ID');
  }

  // Fetch customer details from PostgreSQL
  const owner = await db.vehicleOwner.findUnique({
    where: {
      id: ownerId
    },
    select: {
      id: true,
      fullName: true,
      phoneEncrypted: true,
      deletedAt: true,

      vehicles: {
        where: {
          deletedAt: null
        },
        select: {
          registrationNumber: true
        },
        orderBy: {
          registrationNumber: 'asc'
        }
      }
    }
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
    .map(vehicle => vehicle.registrationNumber)
    .join('\n');

  // Map database fields to Zoho CRM fields
  const fields: Record<string, string | null> = {
    Customer_Source_ID: owner.id,
    Name: owner.fullName.trim(),
    Registration_Number: registrationNumbers || null
  };

  // Decrypt and include customer contact number
  if (process.env.ZOHO_INCLUDE_CONTACT_DETAILS === 'true') {
    fields.Contact_Number = decryptPII(
      owner.phoneEncrypted
    );
  }

  // Create or update the existing CRM customer
  const crmRecordId = await zohoPost('Customers/upsert', {
    data: [fields],

    duplicate_check_fields: [
      'Customer_Source_ID'
    ],

    trigger: []
  });

  // Return CRM record ID for Notes and Attachments
  return crmRecordId;
}
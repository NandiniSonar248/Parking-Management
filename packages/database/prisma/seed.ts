import crypto from 'node:crypto';
import path from 'node:path';
import dotenv from 'dotenv';
import {
  PaymentMethod,
  PaymentStatus,
  PaymentVerificationState,
  RoleName,
  VehicleType,
} from '@prisma/client';
import argon2 from 'argon2';
import {
  PERMISSIONS,
  ROLE_NAMES,
  ROLE_PERMISSIONS_MAP,
  calculateParkingFee,
  generateOpaqueSessionToken,
  type RateSnapshot,
} from '@parking/shared';
import { createPrismaClient } from '../src/index.js';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });
dotenv.config();

const prisma = createPrismaClient();

function encryptSeedPII(plaintext: string): string {
  const masterHex = process.env.ENCRYPTION_MASTER_KEY;
  if (!masterHex || !/^[0-9a-fA-F]{64}$/.test(masterHex)) {
    throw new Error('ENCRYPTION_MASTER_KEY (64 hex chars) is required for seeding encrypted PII.');
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(masterHex, 'hex'), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function computeSeedBlindIndex(value: string): string {
  const keyHex = process.env.BLIND_INDEX_KEY;
  if (!keyHex || !/^[0-9a-fA-F]{64}$/.test(keyHex)) {
    throw new Error('BLIND_INDEX_KEY (64 hex chars) is required for seeding blind indexes.');
  }
  const normalized = value.trim().toLowerCase().replace(/\s+/g, '');
  return crypto.createHmac('sha256', Buffer.from(keyHex, 'hex')).update(normalized).digest('hex');
}

function daysAgo(days: number, durationMinutes = 120): { entry: Date; exit: Date } {
  const entry = new Date(Date.now() - days * 86_400_000);
  const exit = new Date(entry.getTime() + durationMinutes * 60_000);
  return { entry, exit };
}

async function clearAllOperationalData(): Promise<void> {
  console.log('Clearing all existing operational & transactional records...');
  await prisma.auditLog.deleteMany();
  await prisma.notification.deleteMany();
  await prisma.chatMessage.deleteMany();
  await prisma.fileMetadata.deleteMany();
  await prisma.syncOperation.deleteMany();
  await prisma.syncCheckpoint.deleteMany();
  await prisma.parkingEventLog.deleteMany();
  await prisma.paymentTransaction.deleteMany();
  await prisma.payment.deleteMany();
  await prisma.qRIdentifier.deleteMany();
  await prisma.parkingSession.deleteMany();
  await prisma.vehicle.deleteMany();
  await prisma.vehicleOwner.deleteMany();
  await prisma.userSession.deleteMany();
  await prisma.device.deleteMany();
  await prisma.parkingSlot.deleteMany();
  await prisma.parkingZone.deleteMany();
  await prisma.parkingRate.deleteMany();
  await prisma.user.deleteMany();
  await prisma.parkingFacility.deleteMany();
}

async function main(): Promise<void> {
  const rolePasswordEnvMap: Record<RoleName, string> = {
    SUPER_ADMIN: 'SEED_SUPERADMIN_PASSWORD',
    PARKING_MANAGER: 'SEED_MANAGER_PASSWORD',
    PARKING_OPERATOR: 'SEED_OPERATOR_PASSWORD',
    CASHIER: 'SEED_CASHIER_PASSWORD',
    SECURITY_STAFF: 'SEED_SECURITY_PASSWORD',
    AUDITOR: 'SEED_AUDITOR_PASSWORD',
  };

  const rolePasswords = new Map<RoleName, string>();
  const seenPasswords = new Set<string>();

  for (const [role, envKey] of Object.entries(rolePasswordEnvMap) as Array<[RoleName, string]>) {
    const pw = process.env[envKey];
    if (!pw || pw.length < 10 || pw.includes('CHANGE_ME')) {
      throw new Error(
        `${envKey} env var (min 10 chars, non-placeholder) is required for distinct per-role credentials.`
      );
    }
    if (seenPasswords.has(pw)) {
      throw new Error(`Security policy violation: ${envKey} must be unique per user role.`);
    }
    seenPasswords.add(pw);
    rolePasswords.set(role, pw);
  }

  if (process.env.SEED_RESET === 'true') {
    await clearAllOperationalData();
  }

  // 1. Permissions
  for (const code of Object.values(PERMISSIONS)) {
    await prisma.permission.upsert({
      where: { code },
      update: {},
      create: { code, description: `Permission ${code}` },
    });
  }

  const allPermissions = await prisma.permission.findMany();
  const permByCode = new Map(allPermissions.map((p) => [p.code, p.id]));

  // 2. Roles + RolePermissions
  const roleMap = new Map<RoleName, string>();
  for (const roleName of ROLE_NAMES) {
    const role = await prisma.role.upsert({
      where: { name: roleName },
      update: {},
      create: {
        name: roleName,
        description: `${roleName} system role`,
      },
    });
    roleMap.set(roleName, role.id);

    const assignedCodes = ROLE_PERMISSIONS_MAP[roleName];
    for (const code of assignedCodes) {
      const permissionId = permByCode.get(code);
      if (!permissionId) continue;
      await prisma.rolePermission.upsert({
        where: {
          roleId_permissionId: {
            roleId: role.id,
            permissionId,
          },
        },
        update: {},
        create: {
          roleId: role.id,
          permissionId,
        },
      });
    }
  }

  // 3. Basement Facilities + Permanent QRs + Zones + Slots + Rates
  const localOriginUrl = process.env.LOCAL_ORIGIN_URL || 'https://park-b1.local';

  const facilitiesConfig: Array<{
    code: string;
    name: string;
    address: string;
    qrToken: string;
    zones: Array<{
      code: string;
      name: string;
      floorLevel: string;
      qrToken: string;
      slots: Array<{ slotNumber: string; vehicleType: VehicleType }>;
    }>;
  }> = [
    {
      code: 'B1-MAIN',
      name: 'Basement Level 1 - Main Parking',
      address: 'Sub-Basement 1, Central Complex',
      qrToken: 'FAC-B1-MAIN',
      zones: [
        {
          code: 'ZONE-A',
          name: 'Basement 1 - Zone A (Cars & SUVs)',
          floorLevel: 'B1',
          qrToken: 'ZONE-B1-A',
          slots: [
            ...Array.from({ length: 8 }, (_, idx) => ({
              slotNumber: `B1-A-${String(idx + 1).padStart(3, '0')}`,
              vehicleType: 'CAR' as VehicleType,
            })),
            ...Array.from({ length: 4 }, (_, idx) => ({
              slotNumber: `B1-A-SUV-${String(idx + 1).padStart(2, '0')}`,
              vehicleType: 'SUV' as VehicleType,
            })),
          ],
        },
        {
          code: 'ZONE-B',
          name: 'Basement 1 - Zone B (Bikes & Commercial)',
          floorLevel: 'B1',
          qrToken: 'ZONE-B1-B',
          slots: [
            ...Array.from({ length: 8 }, (_, idx) => ({
              slotNumber: `B1-B-BK-${String(idx + 1).padStart(2, '0')}`,
              vehicleType: 'BIKE' as VehicleType,
            })),
            ...Array.from({ length: 4 }, (_, idx) => ({
              slotNumber: `B1-B-CM-${String(idx + 1).padStart(2, '0')}`,
              vehicleType: 'COMMERCIAL' as VehicleType,
            })),
          ],
        },
      ],
    },
    {
      code: 'B2-EAST',
      name: 'Basement Level 2 - East Wing',
      address: 'Sub-Basement 2, East Tower',
      qrToken: 'FAC-B2-EAST',
      zones: [
        {
          code: 'ZONE-C',
          name: 'Basement 2 - Zone C (Overflow Cars & SUVs)',
          floorLevel: 'B2',
          qrToken: 'ZONE-B2-C',
          slots: [
            ...Array.from({ length: 8 }, (_, idx) => ({
              slotNumber: `B2-C-${String(idx + 1).padStart(3, '0')}`,
              vehicleType: 'CAR' as VehicleType,
            })),
            ...Array.from({ length: 4 }, (_, idx) => ({
              slotNumber: `B2-C-SUV-${String(idx + 1).padStart(2, '0')}`,
              vehicleType: 'SUV' as VehicleType,
            })),
          ],
        },
      ],
    },
  ];

  const createdFacilities = new Map<string, string>();
  const slotByNumber = new Map<string, { id: string; facilityId: string; vehicleType: VehicleType }>();
  const rateByFacAndType = new Map<
    string,
    { id: string; snapshotBase: Omit<RateSnapshot, 'capturedAt'> }
  >();

  for (const fc of facilitiesConfig) {
    const totalSlots = fc.zones.reduce((s, z) => s + z.slots.length, 0);
    const facility = await prisma.parkingFacility.upsert({
      where: { code: fc.code },
      update: { localOriginUrl, totalCapacity: totalSlots, isActive: true },
      create: {
        code: fc.code,
        name: fc.name,
        address: fc.address,
        timezone: 'Asia/Kolkata',
        localOriginUrl,
        totalCapacity: totalSlots,
        isActive: true,
      },
    });
    createdFacilities.set(fc.code, facility.id);

    await prisma.qRIdentifier.upsert({
      where: { publicToken: fc.qrToken },
      update: { facilityId: facility.id, isActive: true },
      create: {
        qrType: 'PERMANENT_FACILITY',
        publicToken: fc.qrToken,
        facilityId: facility.id,
        isActive: true,
      },
    });

    for (const zc of fc.zones) {
      const zone = await prisma.parkingZone.upsert({
        where: { facilityId_code: { facilityId: facility.id, code: zc.code } },
        update: { capacity: zc.slots.length },
        create: {
          facilityId: facility.id,
          code: zc.code,
          name: zc.name,
          floorLevel: zc.floorLevel,
          capacity: zc.slots.length,
        },
      });

      await prisma.qRIdentifier.upsert({
        where: { publicToken: zc.qrToken },
        update: { facilityId: facility.id, zoneId: zone.id, isActive: true },
        create: {
          qrType: 'PERMANENT_ZONE',
          publicToken: zc.qrToken,
          facilityId: facility.id,
          zoneId: zone.id,
          isActive: true,
        },
      });

      for (const sl of zc.slots) {
        const slot = await prisma.parkingSlot.upsert({
          where: { zoneId_slotNumber: { zoneId: zone.id, slotNumber: sl.slotNumber } },
          update: {},
          create: {
            zoneId: zone.id,
            slotNumber: sl.slotNumber,
            vehicleType: sl.vehicleType,
            status: 'AVAILABLE',
          },
        });
        slotByNumber.set(sl.slotNumber, {
          id: slot.id,
          facilityId: facility.id,
          vehicleType: sl.vehicleType,
        });
      }
    }

    const rates: Array<{
      vehicleType: VehicleType;
      name: string;
      baseFee: number;
      hourlyRate: number;
      dailyMaxRate: number;
    }> = [
      { vehicleType: 'BIKE', name: 'Two-Wheeler Standard', baseFee: 20, hourlyRate: 15, dailyMaxRate: 120 },
      { vehicleType: 'CAR', name: 'Car Standard', baseFee: 50, hourlyRate: 30, dailyMaxRate: 300 },
      { vehicleType: 'SUV', name: 'SUV Standard', baseFee: 70, hourlyRate: 40, dailyMaxRate: 400 },
      { vehicleType: 'COMMERCIAL', name: 'Commercial Standard', baseFee: 100, hourlyRate: 60, dailyMaxRate: 600 },
    ];

    for (const r of rates) {
      let rate = await prisma.parkingRate.findFirst({
        where: { facilityId: facility.id, vehicleType: r.vehicleType, isActive: true },
      });
      if (!rate) {
        rate = await prisma.parkingRate.create({
          data: {
            facilityId: facility.id,
            vehicleType: r.vehicleType,
            name: r.name,
            currency: 'INR',
            gracePeriodMins: 15,
            baseFee: r.baseFee,
            hourlyRate: r.hourlyRate,
            dailyMaxRate: r.dailyMaxRate,
            isActive: true,
          },
        });
      }
      rateByFacAndType.set(`${facility.id}:${r.vehicleType}`, {
        id: rate.id,
        snapshotBase: {
          rateId: rate.id,
          name: rate.name,
          vehicleType: rate.vehicleType,
          currency: rate.currency,
          gracePeriodMins: rate.gracePeriodMins,
          baseFee: Number(rate.baseFee),
          hourlyRate: Number(rate.hourlyRate),
          dailyMaxRate: Number(rate.dailyMaxRate),
        },
      });
    }
  }

  const b1Id = createdFacilities.get('B1-MAIN')!;

  // 4. Seed Default Users with distinct Argon2id-hashed passwords
  const seedUsers: Array<{ username: string; fullName: string; role: RoleName }> = [
    { username: 'superadmin', fullName: 'Facility Super Admin', role: 'SUPER_ADMIN' },
    { username: 'manager', fullName: 'Basement Parking Manager', role: 'PARKING_MANAGER' },
    { username: 'operator', fullName: 'Gate Parking Operator', role: 'PARKING_OPERATOR' },
    { username: 'cashier', fullName: 'Booth Cashier', role: 'CASHIER' },
    { username: 'security', fullName: 'Basement Security Officer', role: 'SECURITY_STAFF' },
    { username: 'auditor', fullName: 'Compliance Auditor', role: 'AUDITOR' },
  ];

  const userIdByUsername = new Map<string, string>();
  for (const u of seedUsers) {
    const roleId = roleMap.get(u.role)!;
    const rawPassword = rolePasswords.get(u.role)!;
    const passwordHash = await argon2.hash(rawPassword, {
      type: argon2.argon2id,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 1,
    });
    const user = await prisma.user.upsert({
      where: { username: u.username },
      update: {
        passwordHash,
        roleId,
        facilityId: u.role === 'SUPER_ADMIN' ? null : b1Id,
        isActive: true,
      },
      create: {
        username: u.username,
        fullName: u.fullName,
        passwordHash,
        roleId,
        facilityId: u.role === 'SUPER_ADMIN' ? null : b1Id,
        isActive: true,
      },
    });
    userIdByUsername.set(u.username, user.id);
  }

  // 5. Seed initial authorized Gate Workstation device
  const seedDeviceCode = process.env.SEED_DEVICE_CODE || 'GATE-PC-01';
  const seedDeviceSecret = process.env.SEED_DEVICE_SECRET;
  let primaryDeviceId: string | null = null;
  if (seedDeviceSecret && seedDeviceSecret.length >= 16) {
    const secretHash = crypto.createHash('sha256').update(seedDeviceSecret).digest('hex');
    const dev = await prisma.device.upsert({
      where: { deviceCode: seedDeviceCode },
      update: { status: 'ACTIVE', publicKeyOrHash: secretHash, facilityId: b1Id },
      create: {
        facilityId: b1Id,
        deviceCode: seedDeviceCode,
        name: 'Primary Gate Workstation',
        deviceType: 'WORKSTATION',
        publicKeyOrHash: secretHash,
        status: 'ACTIVE',
      },
    });
    primaryDeviceId = dev.id;
  }

  // 6. Seed 6-Month Vehicle & Parking History (only if no sessions exist yet, or after SEED_RESET=true)
  const existingSessions = await prisma.parkingSession.count();
  if (existingSessions === 0) {
    const vehiclesSeed: Array<{
      plate: string;
      type: VehicleType;
      brand: string;
      model: string;
      color: string;
      ownerName: string;
      phone: string;
      email: string;
    }> = [
      { plate: 'MH08H3725', type: 'SUV', brand: 'BMW', model: 'M4 Competition', color: 'Black', ownerName: 'Rakesh Sharma', phone: '+91 98201 17666', email: 'rakesh.sharma@example.com' },
      { plate: 'KA01MJ4412', type: 'CAR', brand: 'Hyundai', model: 'Creta', color: 'White', ownerName: 'Ananya Nair', phone: '+91 98450 22190', email: 'ananya.nair@example.com' },
      { plate: 'DL03CB9011', type: 'CAR', brand: 'Honda', model: 'City', color: 'Silver', ownerName: 'Vikram Mehta', phone: '+91 98111 33409', email: 'vikram.mehta@example.com' },
      { plate: 'MH12PQ7781', type: 'SUV', brand: 'Mahindra', model: 'XUV700', color: 'Midnight Blue', ownerName: 'Priya Kulkarni', phone: '+91 97650 88214', email: 'priya.k@example.com' },
      { plate: 'KA05EN2309', type: 'BIKE', brand: 'Royal Enfield', model: 'Classic 350', color: 'Gunmetal Grey', ownerName: 'Arjun Rao', phone: '+91 99001 45092', email: 'arjun.rao@example.com' },
      { plate: 'TN09AX5510', type: 'CAR', brand: 'Tata', model: 'Nexon EV', color: 'Teal', ownerName: 'Karthik Subramanian', phone: '+91 94440 61208', email: 'karthik.s@example.com' },
      { plate: 'MH01TR8820', type: 'COMMERCIAL', brand: 'Tata', model: 'Ace Gold', color: 'White', ownerName: 'Suresh Yadav', phone: '+91 98212 90871', email: 'suresh.logistics@example.com' },
      { plate: 'KA03ZZ1194', type: 'BIKE', brand: 'Ather', model: '450X', color: 'Space Grey', ownerName: 'Neha Verma', phone: '+91 98860 77341', email: 'neha.verma@example.com' },
      { plate: 'GJ05KL6402', type: 'CAR', brand: 'Maruti Suzuki', model: 'Grand Vitara', color: 'Red', ownerName: 'Rohan Patel', phone: '+91 98250 51923', email: 'rohan.patel@example.com' },
      { plate: 'KA02MN3088', type: 'SUV', brand: 'Toyota', model: 'Fortuner', color: 'Pearl White', ownerName: 'Deepak Hegde', phone: '+91 98451 66402', email: 'deepak.hegde@example.com' },
    ];

    const vehicleIdByPlate = new Map<string, string>();
    for (const v of vehiclesSeed) {
      const digits = v.phone.replace(/\s+/g, '');
      const owner = await prisma.vehicleOwner.create({
        data: {
          fullName: v.ownerName,
          phoneEncrypted: encryptSeedPII(v.phone),
          phoneHash: computeSeedBlindIndex(v.phone),
          phoneLast4: digits.slice(-4).padStart(4, '*'),
          emailEncrypted: encryptSeedPII(v.email),
          originDeviceId: primaryDeviceId,
          syncStatus: 'SYNCED',
        },
      });

      const createdVeh = await prisma.vehicle.create({
        data: {
          registrationNumber: v.plate,
          vehicleType: v.type,
          brand: v.brand,
          model: v.model,
          color: v.color,
          ownerId: owner.id,
          originDeviceId: primaryDeviceId,
          syncStatus: 'SYNCED',
        },
      });
      vehicleIdByPlate.set(v.plate, createdVeh.id);
    }

    // 21 historical exited sessions spread across the last 6 months (1 to 175 days ago) + 3 active PARKED sessions
    const historyPlan: Array<{
      plate: string;
      slot: string;
      daysBack: number;
      durationMins: number;
      method: PaymentMethod;
      verified: boolean;
      active?: boolean;
      partialPay?: boolean;
    }> = [
      // Month 6 (~150-175 days ago)
      { plate: 'MH08H3725', slot: 'B1-A-SUV-01', daysBack: 174, durationMins: 260, method: 'CASH', verified: true },
      { plate: 'KA01MJ4412', slot: 'B1-A-001', daysBack: 168, durationMins: 145, method: 'OFFLINE_UPI_MANUAL', verified: true },
      { plate: 'MH01TR8820', slot: 'B1-B-CM-01', daysBack: 161, durationMins: 420, method: 'CORPORATE_VOUCHER', verified: true },
      // Month 5 (~120-149 days ago)
      { plate: 'MH08H3725', slot: 'B1-A-SUV-02', daysBack: 142, durationMins: 190, method: 'OFFLINE_CARD_TERMINAL', verified: true },
      { plate: 'DL03CB9011', slot: 'B1-A-002', daysBack: 135, durationMins: 95, method: 'CASH', verified: true },
      { plate: 'KA05EN2309', slot: 'B1-B-BK-01', daysBack: 126, durationMins: 310, method: 'CASH', verified: true },
      { plate: 'KA02MN3088', slot: 'B2-C-SUV-01', daysBack: 121, durationMins: 610, method: 'OFFLINE_CARD_TERMINAL', verified: true },
      // Month 4 (~90-119 days ago)
      { plate: 'TN09AX5510', slot: 'B1-A-003', daysBack: 112, durationMins: 185, method: 'OFFLINE_UPI_MANUAL', verified: true },
      { plate: 'MH12PQ7781', slot: 'B1-A-SUV-03', daysBack: 103, durationMins: 240, method: 'CASH', verified: true },
      { plate: 'GJ05KL6402', slot: 'B2-C-001', daysBack: 96, durationMins: 120, method: 'CASH', verified: true },
      { plate: 'MH08H3725', slot: 'B1-A-SUV-01', daysBack: 91, durationMins: 480, method: 'OFFLINE_CARD_TERMINAL', verified: true },
      // Month 3 (~60-89 days ago)
      { plate: 'KA03ZZ1194', slot: 'B1-B-BK-02', daysBack: 82, durationMins: 75, method: 'OFFLINE_UPI_MANUAL', verified: true },
      { plate: 'KA01MJ4412', slot: 'B1-A-004', daysBack: 74, durationMins: 330, method: 'CASH', verified: true },
      { plate: 'MH01TR8820', slot: 'B1-B-CM-02', daysBack: 66, durationMins: 150, method: 'CORPORATE_VOUCHER', verified: true },
      // Month 2 (~30-59 days ago)
      { plate: 'DL03CB9011', slot: 'B2-C-002', daysBack: 53, durationMins: 210, method: 'CASH', verified: true },
      { plate: 'MH08H3725', slot: 'B1-A-SUV-02', daysBack: 44, durationMins: 165, method: 'OFFLINE_UPI_MANUAL', verified: true },
      { plate: 'TN09AX5510', slot: 'B1-A-005', daysBack: 35, durationMins: 540, method: 'OFFLINE_CARD_TERMINAL', verified: true },
      // Month 1 (~1-29 days ago)
      { plate: 'KA02MN3088', slot: 'B1-A-SUV-04', daysBack: 22, durationMins: 135, method: 'CASH', verified: true },
      { plate: 'GJ05KL6402', slot: 'B1-A-006', daysBack: 14, durationMins: 85, method: 'ONLINE_GATEWAY', verified: false },
      { plate: 'KA05EN2309', slot: 'B1-B-BK-03', daysBack: 7, durationMins: 195, method: 'CASH', verified: false },
      { plate: 'MH12PQ7781', slot: 'B2-C-SUV-02', daysBack: 2, durationMins: 110, method: 'OFFLINE_UPI_MANUAL', verified: false, partialPay: true },
      // Currently PARKED (active right now — leaves plenty of CAR slots open in B1-MAIN)
      { plate: 'MH08H3725', slot: 'B1-A-SUV-02', daysBack: 0.15, durationMins: 0, method: 'CASH', verified: false, active: true },
      { plate: 'KA01MJ4412', slot: 'B1-A-001', daysBack: 0.08, durationMins: 0, method: 'CASH', verified: false, active: true },
      { plate: 'KA03ZZ1194', slot: 'B1-B-BK-01', daysBack: 0.04, durationMins: 0, method: 'CASH', verified: false, active: true },
    ];

    const operatorId = userIdByUsername.get('operator') ?? null;
    const cashierId = userIdByUsername.get('cashier') ?? null;

    for (let i = 0; i < historyPlan.length; i++) {
      const item = historyPlan[i]!;
      const slotInfo = slotByNumber.get(item.slot);
      const vehicleId = vehicleIdByPlate.get(item.plate);
      if (!slotInfo || !vehicleId) continue;

      const rateInfo = rateByFacAndType.get(`${slotInfo.facilityId}:${slotInfo.vehicleType}`)!;
      const { entry, exit } = daysAgo(item.daysBack, item.durationMins);
      const rateSnapshot: RateSnapshot = {
        ...rateInfo.snapshotBase,
        capturedAt: entry.toISOString(),
      };

      const datePart = entry.toISOString().slice(0, 10).replace(/-/g, '');
      const sessionCode = `PK-${datePart}-${String(i + 101).padStart(4, '0')}`;
      const qrToken = generateOpaqueSessionToken();

      if (item.active) {
        await prisma.parkingSlot.update({
          where: { id: slotInfo.id },
          data: { status: 'OCCUPIED' },
        });
      }

      const fee = item.active
        ? { durationMinutes: 0, calculatedFee: 0 }
        : calculateParkingFee(entry, exit, rateSnapshot);
      const paidAmt = item.active
        ? 0
        : item.partialPay
          ? Math.max(20, Math.floor(fee.calculatedFee / 2))
          : fee.calculatedFee;
      const payStatus: PaymentStatus = item.active
        ? 'UNPAID'
        : paidAmt >= fee.calculatedFee
          ? 'PAID'
          : 'PARTIALLY_PAID';

      const session = await prisma.parkingSession.create({
        data: {
          sessionCode,
          facilityId: slotInfo.facilityId,
          vehicleId,
          slotId: slotInfo.id,
          rateId: rateInfo.id,
          rateSnapshot: rateSnapshot as object,
          entryTime: entry,
          exitTime: item.active ? null : exit,
          durationMinutes: item.active ? null : fee.durationMinutes,
          calculatedFee: fee.calculatedFee,
          discountAmount: 0,
          finalAmount: fee.calculatedFee,
          parkingStatus: item.active ? 'PARKED' : 'EXITED',
          paymentStatus: payStatus,
          entryDeviceId: primaryDeviceId,
          exitDeviceId: item.active ? null : primaryDeviceId,
          syncStatus: 'SYNCED',
        },
      });

      await prisma.qRIdentifier.create({
        data: {
          qrType: 'VEHICLE_SESSION',
          publicToken: qrToken,
          facilityId: slotInfo.facilityId,
          sessionId: session.id,
          isActive: true,
        },
      });

      await prisma.parkingEventLog.create({
        data: {
          sessionId: session.id,
          eventType: 'VEHICLE_ENTRY',
          deviceId: primaryDeviceId,
          actorUserId: operatorId,
          idempotencyKey: crypto.randomUUID(),
          occurredAt: entry,
          payload: { slotNumber: item.slot, plate: item.plate },
        },
      });

      const payment = await prisma.payment.create({
        data: {
          sessionId: session.id,
          receiptNumber: `RCPT-${sessionCode}`,
          amountDue: fee.calculatedFee,
          amountPaid: paidAmt,
          currency: 'INR',
          paymentStatus: payStatus,
          syncStatus: 'SYNCED',
        },
      });

      if (!item.active && paidAmt > 0) {
        const verificationState: PaymentVerificationState = item.verified
          ? 'VERIFIED'
          : 'RECORDED_LOCALLY';
        await prisma.paymentTransaction.create({
          data: {
            paymentId: payment.id,
            idempotencyKey: crypto.randomUUID(),
            transactionType: 'PAYMENT',
            method: item.method,
            amount: paidAmt,
            verificationState,
            recordedByUserId: cashierId,
            recordedByDeviceId: primaryDeviceId,
            recordedAt: exit,
            verifiedAt: item.verified ? exit : null,
            syncStatus: 'SYNCED',
          },
        });

        await prisma.parkingEventLog.create({
          data: {
            sessionId: session.id,
            eventType: 'VEHICLE_EXIT',
            deviceId: primaryDeviceId,
            actorUserId: operatorId,
            idempotencyKey: crypto.randomUUID(),
            occurredAt: exit,
            payload: { finalAmount: fee.calculatedFee, durationMinutes: fee.durationMinutes },
          },
        });
      }
    }

    if (operatorId) {
      await prisma.chatMessage.create({
        data: {
          senderUserId: operatorId,
          originDeviceId: primaryDeviceId,
          channel: 'FACILITY_GENERAL',
          messageText: 'Basement B1-MAIN & B2-EAST morning shift started. All barrier scanners operational.',
          syncStatus: 'SYNCED',
        },
      });
    }
  }

  console.log(
    'Seed completed: 2 basements (B1-MAIN, B2-EAST), 36 slots, 6 roles/users, 10 vehicles, and 6 months of parking/payment history.'
  );
}

main()
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

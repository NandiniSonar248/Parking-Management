import { calculateParkingFee, type ParsedQRPayload } from '@parking/shared';
import { db, type LocalParkingSession } from '../../db/dexie';

export interface HistoricalSessionRow {
  id: string;
  sessionCode: string;
  registrationNumber: string;
  vehicleType: string;
  brand?: string | null;
  model?: string | null;
  color?: string | null;
  ownerDisplayName?: string | null;
  ownerPhoneMasked?: string | null;
  slotNumber: string;
  entryTime: string;
  exitTime?: string | null;
  durationMinutes: number;
  finalAmount: number;
  amountPaid?: number;
  parkingStatus: string;
  paymentStatus: string;
}

export function clampHistoryMonths(months: number): number {
  if (!Number.isFinite(months) || months <= 0) return 12;
  return Math.min(12, Math.max(1, Math.floor(months)));
}

export function computeMonthsCutoffIso(months: number, now = new Date()): string {
  const safeMonths = clampHistoryMonths(months);
  const cutoff = new Date(now);
  cutoff.setMonth(cutoff.getMonth() - safeMonths);
  return cutoff.toISOString();
}

/**
 * Resolves Permanent Facility/Zone QRs and Vehicle Session QRs completely offline
 * from IndexedDB, including past car details & parking history up to 12 months (1 year).
 */
export async function resolveQRFromIndexedDB(
  parsed: ParsedQRPayload,
  monthsBack = 12
): Promise<{
  kind: 'PERMANENT_FACILITY' | 'PERMANENT_ZONE' | 'VEHICLE_SESSION';
  data: Record<string, unknown>;
} | null> {
  const months = clampHistoryMonths(monthsBack);
  const cutoffIso = computeMonthsCutoffIso(months);

  const [allVehicles, allPayments] = await Promise.all([
    db.vehicles.toArray(),
    db.payments.toArray(),
  ]);
  const vehicleById = new Map(allVehicles.map((v) => [v.id, v]));
  const paymentBySessionId = new Map(allPayments.map((p) => [p.sessionId, p]));

  const mapSessionRow = (s: LocalParkingSession): HistoricalSessionRow => {
    const veh = vehicleById.get(s.vehicleId);
    const pay = paymentBySessionId.get(s.id);
    const est =
      s.parkingStatus === 'PARKED'
        ? calculateParkingFee(s.entryTime, new Date(), s.rateSnapshot)
        : { durationMinutes: s.durationMinutes ?? 0, calculatedFee: s.finalAmount };
    return {
      id: s.id,
      sessionCode: s.sessionCode,
      registrationNumber: veh?.registrationNumber ?? s.registrationNumber,
      vehicleType: veh?.vehicleType ?? s.vehicleType,
      brand: veh?.brand ?? null,
      model: veh?.model ?? null,
      color: veh?.color ?? null,
      ownerDisplayName: veh?.ownerName ?? s.ownerName,
      ownerPhoneMasked: veh?.ownerPhoneLast4 ? `******${veh.ownerPhoneLast4}` : null,
      slotNumber: s.slotNumber,
      entryTime: s.entryTime,
      exitTime: s.exitTime ?? null,
      durationMinutes: est.durationMinutes,
      finalAmount: s.parkingStatus === 'PARKED' ? est.calculatedFee : s.finalAmount,
      amountPaid: pay?.amountPaid ?? 0,
      parkingStatus: s.parkingStatus,
      paymentStatus: s.paymentStatus,
    };
  };

  if (parsed.kind === 'PERMANENT_FACILITY') {
    const fac = await db.facilities.where('qrPublicToken').equals(parsed.publicToken).first();
    if (!fac) return null;

    const [zones, allSlots, allRates, sessions] = await Promise.all([
      db.zones.where('facilityId').equals(fac.id).toArray(),
      db.slots.toArray(),
      db.rates.toArray(),
      db.parkingSessions
        .where('facilityId')
        .equals(fac.id)
        .and((s) => s.entryTime >= cutoffIso)
        .toArray(),
    ]);

    const zoneIds = new Set(zones.map((z) => z.id));
    const facSlots = allSlots.filter((sl) => zoneIds.has(sl.zoneId));
    const pastSessions = sessions
      .sort((a, b) => b.entryTime.localeCompare(a.entryTime))
      .slice(0, 300)
      .map(mapSessionRow);

    return {
      kind: 'PERMANENT_FACILITY',
      data: {
        retrievedAt: new Date().toISOString(),
        monthsWindow: months,
        facility: {
          ...fac,
          totalSlots: facSlots.length,
          availableSlots: facSlots.filter((s) => s.status === 'AVAILABLE').length,
          occupiedSlots: facSlots.filter((s) => s.status === 'OCCUPIED').length,
          rates: allRates,
        },
        pastSessions,
      },
    };
  }

  if (parsed.kind === 'PERMANENT_ZONE') {
    const zone = await db.zones.where('qrPublicToken').equals(parsed.publicToken).first();
    if (!zone) return null;

    const zoneSlots = await db.slots.where('zoneId').equals(zone.id).toArray();
    const zoneSlotIds = new Set(zoneSlots.map((s) => s.id));
    const sessions = await db.parkingSessions
      .filter((s) => zoneSlotIds.has(s.slotId) && s.entryTime >= cutoffIso)
      .toArray();

    const pastSessions = sessions
      .sort((a, b) => b.entryTime.localeCompare(a.entryTime))
      .slice(0, 300)
      .map(mapSessionRow);

    return {
      kind: 'PERMANENT_ZONE',
      data: {
        retrievedAt: new Date().toISOString(),
        monthsWindow: months,
        zone: {
          ...zone,
          totalSlots: zoneSlots.length,
          availableSlots: zoneSlots.filter((s) => s.status === 'AVAILABLE').length,
          occupiedSlots: zoneSlots.filter((s) => s.status === 'OCCUPIED').length,
        },
        pastSessions,
      },
    };
  }

  // VEHICLE_SESSION QR
  const session = await db.parkingSessions.where('qrPublicToken').equals(parsed.publicToken).first();
  if (!session) return null;

  const veh = vehicleById.get(session.vehicleId);
  const payment = paymentBySessionId.get(session.id);
  const est =
    session.parkingStatus === 'PARKED'
      ? calculateParkingFee(session.entryTime, new Date(), session.rateSnapshot)
      : { durationMinutes: session.durationMinutes ?? 0, calculatedFee: session.finalAmount };

  const pastVehicleSessions = (
    await db.parkingSessions
      .where('vehicleId')
      .equals(session.vehicleId)
      .and((s) => s.entryTime >= cutoffIso)
      .toArray()
  )
    .sort((a, b) => b.entryTime.localeCompare(a.entryTime))
    .slice(0, 200)
    .map(mapSessionRow);

  const totalPaid = pastVehicleSessions.reduce((sum, ps) => sum + (ps.amountPaid ?? 0), 0);

  return {
    kind: 'VEHICLE_SESSION',
    data: {
      monthsWindow: months,
      session: {
        id: session.id,
        sessionCode: session.sessionCode,
        registrationNumber: veh?.registrationNumber ?? session.registrationNumber,
        vehicleType: veh?.vehicleType ?? session.vehicleType,
        brand: veh?.brand ?? null,
        model: veh?.model ?? null,
        color: veh?.color ?? null,
        ownerDisplayName: veh?.ownerName ?? session.ownerName,
        ownerPhoneMasked: veh?.ownerPhoneLast4 ? `******${veh.ownerPhoneLast4}` : null,
        slotNumber: session.slotNumber,
        entryTime: session.entryTime,
        exitTime: session.exitTime,
        durationMinutes: est.durationMinutes,
        estimatedOrFinalAmount:
          session.parkingStatus === 'PARKED' ? est.calculatedFee : session.finalAmount,
        amountPaid: payment?.amountPaid ?? 0,
        currency: session.rateSnapshot.currency,
        parkingStatus: session.parkingStatus,
        paymentStatus: session.paymentStatus,
      },
      historySummary: {
        monthsWindow: months,
        totalVisits: pastVehicleSessions.length,
        totalPaid: Number(totalPaid.toFixed(2)),
      },
      pastSessions: pastVehicleSessions,
    },
  };
}

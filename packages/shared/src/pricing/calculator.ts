export interface RateSnapshot {
  rateId: string;
  name: string;
  vehicleType: 'CAR' | 'BIKE' | 'SUV' | 'COMMERCIAL';
  currency: string;
  gracePeriodMins: number;
  baseFee: number;
  hourlyRate: number;
  dailyMaxRate: number;
  capturedAt: string;
}

export interface FeeCalculationResult {
  durationMinutes: number;
  billableDays: number;
  remainderBillableHours: number;
  calculatedFee: number;
  withinGracePeriod: boolean;
}

/**
 * Deterministic parking fee calculator using the session's immutable pricing snapshot.
 * Runs identically in the browser (offline) and on local/cloud Node.js servers.
 */
export function calculateParkingFee(
  entryTimeIso: string | Date,
  exitTimeIso: string | Date,
  rate: RateSnapshot
): FeeCalculationResult {
  const entryMs = new Date(entryTimeIso).getTime();
  const exitMs = new Date(exitTimeIso).getTime();

  if (Number.isNaN(entryMs) || Number.isNaN(exitMs)) {
    throw new Error('Invalid entryTime or exitTime for fee calculation');
  }
  if (exitMs < entryMs) {
    throw new Error('Exit time cannot be earlier than entry time');
  }

  const durationMinutes = Math.max(0, Math.ceil((exitMs - entryMs) / 60_000));

  if (durationMinutes <= rate.gracePeriodMins) {
    return {
      durationMinutes,
      billableDays: 0,
      remainderBillableHours: 0,
      calculatedFee: 0,
      withinGracePeriod: true,
    };
  }

  const MINUTES_PER_DAY = 24 * 60;
  const fullDays = Math.floor(durationMinutes / MINUTES_PER_DAY);
  const remainderMinutes = durationMinutes % MINUTES_PER_DAY;
  const remainderHours = remainderMinutes > 0 ? Math.ceil(remainderMinutes / 60) : 0;

  let remainderFee = 0;
  if (remainderHours > 0) {
    // First billable block includes baseFee when no full days have passed; otherwise hourly
    const rawRemainder =
      fullDays === 0
        ? rate.baseFee + Math.max(0, remainderHours - 1) * rate.hourlyRate
        : remainderHours * rate.hourlyRate;
    remainderFee = Math.min(rawRemainder, rate.dailyMaxRate);
  }

  const totalFee = roundCurrency(fullDays * rate.dailyMaxRate + remainderFee);

  return {
    durationMinutes,
    billableDays: fullDays,
    remainderBillableHours: remainderHours,
    calculatedFee: totalFee,
    withinGracePeriod: false,
  };
}

export function roundCurrency(amount: number): number {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

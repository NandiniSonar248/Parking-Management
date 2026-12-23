import { describe, expect, it } from 'vitest';
import {
  calculateParkingFee,
  buildPermanentQRUrl,
  buildSessionQRUrl,
  generateOpaqueSessionToken,
  parseQRInput,
  verifyOpaqueTokenFormat,
  hasPermission,
  PERMISSIONS,
  normalizeRegistrationNumber,
} from '../src/index.js';

describe('@parking/shared domain primitives', () => {
  it('calculates zero fee within grace period', () => {
    const res = calculateParkingFee('2026-12-19T10:00:00.000Z', '2026-12-19T10:15:00.000Z', {
      rateId: 'r1',
      name: 'Car Standard',
      vehicleType: 'CAR',
      currency: 'INR',
      gracePeriodMins: 15,
      baseFee: 50,
      hourlyRate: 30,
      dailyMaxRate: 300,
      capturedAt: '2026-12-19T10:00:00.000Z',
    });
    expect(res.withinGracePeriod).toBe(true);
    expect(res.calculatedFee).toBe(0);
  });

  it('caps daily fee at dailyMaxRate and handles multi-day spans', () => {
    const res = calculateParkingFee('2026-12-19T10:00:00.000Z', '2026-12-20T12:10:00.000Z', {
      rateId: 'r1',
      name: 'Car Standard',
      vehicleType: 'CAR',
      currency: 'INR',
      gracePeriodMins: 15,
      baseFee: 50,
      hourlyRate: 40,
      dailyMaxRate: 250,
      capturedAt: '2026-12-19T10:00:00.000Z',
    });
    expect(res.billableDays).toBe(1);
    expect(res.remainderBillableHours).toBe(3);
    // Day 1 = 250 + 3 hours * 40 = 120 => 370
    expect(res.calculatedFee).toBe(370);
  });

  it('builds and parses non-PII permanent & session QR payloads', () => {
    const facUrl = buildPermanentQRUrl('https://park-b1.local/', 'PERMANENT_FACILITY', 'FAC-B1-MAIN');
    expect(facUrl).toBe('https://park-b1.local/q/fac/FAC-B1-MAIN');
    expect(parseQRInput(facUrl)).toEqual({
      kind: 'PERMANENT_FACILITY',
      publicToken: 'FAC-B1-MAIN',
      raw: facUrl,
    });

    const token = generateOpaqueSessionToken();
    expect(verifyOpaqueTokenFormat(token)).toBe(true);
    const sesUrl = buildSessionQRUrl('https://park-b1.local', token);
    const parsed = parseQRInput(sesUrl);
    expect(parsed?.kind).toBe('VEHICLE_SESSION');
    expect(parsed?.publicToken).toBe(token);
  });

  it('enforces RBAC role permissions', () => {
    expect(hasPermission('CASHIER', PERMISSIONS.PAYMENT_RECORD)).toBe(true);
    expect(hasPermission('CASHIER', PERMISSIONS.PAYMENT_REFUND)).toBe(false);
    expect(hasPermission('SUPER_ADMIN', PERMISSIONS.BACKUP_MANAGE)).toBe(true);
    expect(hasPermission('AUDITOR', PERMISSIONS.VEHICLE_WRITE)).toBe(false);
  });

  it('normalizes vehicle registration numbers', () => {
    expect(normalizeRegistrationNumber(' ka-01 ab 1234 ')).toBe('KA-01AB1234');
  });
});

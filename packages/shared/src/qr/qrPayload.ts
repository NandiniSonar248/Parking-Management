export type QRKind = 'PERMANENT_FACILITY' | 'PERMANENT_ZONE' | 'VEHICLE_SESSION';

export interface ParsedQRPayload {
  kind: QRKind;
  publicToken: string;
  raw: string;
}

const FACILITY_PREFIX = '/q/fac/';
const ZONE_PREFIX = '/q/zone/';
const SESSION_PREFIX = '/q/ses/';

/**
 * Builds a permanent, non-PII URL QR string for a facility or zone.
 * Never contains vehicle, owner, or payment data.
 */
export function buildPermanentQRUrl(localOriginUrl: string, kind: 'PERMANENT_FACILITY' | 'PERMANENT_ZONE', publicToken: string): string {
  const origin = localOriginUrl.replace(/\/+$/, '');
  const segment = kind === 'PERMANENT_FACILITY' ? FACILITY_PREFIX : ZONE_PREFIX;
  return `${origin}${segment}${encodeURIComponent(publicToken)}`;
}

/**
 * Builds an opaque URL QR string for a vehicle parking session.
 * Contains only an unpredictable opaque token, zero PII.
 */
export function buildSessionQRUrl(localOriginUrl: string, publicToken: string): string {
  const origin = localOriginUrl.replace(/\/+$/, '');
  return `${origin}${SESSION_PREFIX}${encodeURIComponent(publicToken)}`;
}

/**
 * Generates an unpredictable CSPRNG token using WebCrypto (works in Browser & Node >= 20).
 */
export function generateOpaqueSessionToken(byteLength = 24): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  const base64 = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  const check = computeCrc8Hex(base64);
  return `${base64}.${check}`;
}

export function verifyOpaqueTokenFormat(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [body, check] = parts;
  if (!body || !check || body.length < 16) return false;
  return computeCrc8Hex(body) === check.toLowerCase();
}

function computeCrc8Hex(input: string): string {
  let crc = 0x00;
  for (let i = 0; i < input.length; i++) {
    crc ^= input.charCodeAt(i);
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x80) !== 0 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
    }
  }
  return crc.toString(16).padStart(2, '0');
}

/**
 * Parses either a full URL QR payload or a manual lookup reference.
 */
export function parseQRInput(rawInput: string): ParsedQRPayload | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  let path = trimmed;
  try {
    if (/^https?:\/\//i.test(trimmed)) {
      const url = new URL(trimmed);
      path = url.pathname;
    }
  } catch {
    return null;
  }

  if (path.includes(FACILITY_PREFIX)) {
    const token = decodeURIComponent(path.split(FACILITY_PREFIX)[1] ?? '').split(/[?#]/)[0]?.trim();
    if (token && /^[A-Za-z0-9._-]{3,80}$/.test(token)) {
      return { kind: 'PERMANENT_FACILITY', publicToken: token, raw: trimmed };
    }
    return null;
  }

  if (path.includes(ZONE_PREFIX)) {
    const token = decodeURIComponent(path.split(ZONE_PREFIX)[1] ?? '').split(/[?#]/)[0]?.trim();
    if (token && /^[A-Za-z0-9._-]{3,80}$/.test(token)) {
      return { kind: 'PERMANENT_ZONE', publicToken: token, raw: trimmed };
    }
    return null;
  }

  if (path.includes(SESSION_PREFIX)) {
    const token = decodeURIComponent(path.split(SESSION_PREFIX)[1] ?? '').split(/[?#]/)[0]?.trim();
    if (token && /^[A-Za-z0-9._-]{16,120}$/.test(token)) {
      return { kind: 'VEHICLE_SESSION', publicToken: token, raw: trimmed };
    }
    return null;
  }

  // Fallback for manual token/reference entry
  if (/^FAC-[A-Za-z0-9_-]{2,64}$/i.test(trimmed)) {
    return { kind: 'PERMANENT_FACILITY', publicToken: trimmed.toUpperCase(), raw: trimmed };
  }
  if (/^ZONE-[A-Za-z0-9_-]{2,64}$/i.test(trimmed)) {
    return { kind: 'PERMANENT_ZONE', publicToken: trimmed.toUpperCase(), raw: trimmed };
  }
  if (verifyOpaqueTokenFormat(trimmed)) {
    return { kind: 'VEHICLE_SESSION', publicToken: trimmed, raw: trimmed };
  }

  return null;
}

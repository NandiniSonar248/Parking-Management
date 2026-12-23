import crypto from 'node:crypto';
import { getEnv } from '../config/env.js';

const AES_ALGO = 'aes-256-gcm';

function getMasterKey(): Buffer {
  return Buffer.from(getEnv().ENCRYPTION_MASTER_KEY, 'hex');
}

function getBlindIndexKey(): Buffer {
  return Buffer.from(getEnv().BLIND_INDEX_KEY, 'hex');
}

/**
 * Encrypts sensitive PII (e.g., owner phone, email) using AES-256-GCM.
 * Format: v1:<ivHex>:<tagHex>:<cipherHex>
 */
export function encryptPII(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(AES_ALGO, getMasterKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptPII(payload: string): string {
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Unsupported encrypted payload format');
  }
  const [, ivHex, tagHex, cipherHex] = parts;
  if (!ivHex || !tagHex || !cipherHex) {
    throw new Error('Malformed encrypted payload');
  }
  const decipher = crypto.createDecipheriv(
    AES_ALGO,
    getMasterKey(),
    Buffer.from(ivHex, 'hex')
  );
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(cipherHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

/**
 * Keyed HMAC-SHA256 blind index for exact lookup without decrypting records.
 */
export function computeBlindIndex(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/\s+/g, '');
  return crypto.createHmac('sha256', getBlindIndexKey()).update(normalized).digest('hex');
}

export function hashSha256(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

import { createHash, createPublicKey, randomBytes, randomInt, timingSafeEqual, verify, type KeyObject } from 'node:crypto';

/** The one kind of device key: ECDSA on P-256 with SHA-256, which the device's chip library signs with. */
export const ALGORITHM = 'ES256';

export const digestOf = (value: string): string => createHash('sha256').update(value).digest('hex');

/** What a device sends of its next secret: the lowercase hex SHA-256 of that secret's text. */
export const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

/** A device's secret: 32 random bytes in base64url. */
export const isDeviceSecret = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

/** A long random secret, safe in a link. */
export const randomSecret = (): string => randomBytes(32).toString('base64url');

/** Six digits (or as many as asked), every number of that length equally likely. */
export const randomDigits = (length = 6): string => String(randomInt(0, 10 ** length)).padStart(length, '0');

/** Same text, compared in constant time. */
export function sameText(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

/**
 * The key a device sends (SPKI DER in base64url, as mbedTLS writes it), or null when it is not a P-256 public key.
 * `text` is the one way this key is written, so that the same key is always found again.
 */
export function readPublicKey(given: unknown): { key: KeyObject; text: string } | null {
  if (typeof given !== 'string' || given.length < 80 || given.length > 200 || !/^[A-Za-z0-9_-]+$/.test(given)) return null;
  try {
    const key = createPublicKey({ key: Buffer.from(given, 'base64url'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null;
    return { key, text: key.export({ format: 'der', type: 'spki' }).toString('base64url') };
  } catch {
    return null;
  }
}

/**
 * What a device signs: a fixed first line, what the signature is for, then each value on its own line. A value with a
 * line break in it is refused, so two different requests can never read as the same text.
 */
export function signedText(purpose: 'start' | 'confirm' | 'signin' | 'session', values: string[]): string {
  return ['universe-device:v1', purpose, ...values].join('\n');
}

/** Whether `signature` (DER, base64url) is this key's signature of exactly these values. */
export function signedBy(key: KeyObject, purpose: 'start' | 'confirm' | 'signin' | 'session', values: string[], signature: unknown): boolean {
  if (typeof signature !== 'string' || signature.length > 200 || values.some((value) => /[\r\n]/.test(value))) return false;
  try {
    return verify('sha256', Buffer.from(signedText(purpose, values)), key, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

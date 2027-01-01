import { constants, createHash, createPublicKey, randomBytes, randomInt, timingSafeEqual, verify, type KeyObject } from 'node:crypto';

/** A device key kept by its software: ECDSA on P-256 with SHA-256. */
export const ALGORITHM = 'ES256';
/**
 * A device key sealed by its chip, one for the device's whole life: RSA 3072, RSASSA-PSS with SHA-256, MGF1 with SHA-256
 * and a salt of exactly 32 bytes. Its link secret never changes, and only the answer "over" ends a link for it.
 */
export const SEALED_ALGORITHM = 'PS256';

export interface DeviceKey {
  key: KeyObject;
  /** The one way this key is written, so that the same key is always found again. */
  text: string;
  algorithm: typeof ALGORITHM | typeof SEALED_ALGORITHM;
}

/** RSA 3072 as SPKI in base64url is 563 characters, and its signature 512. */
const KEY_TEXT_MAX = 600;
const SEALED_SIGNATURE = 512;

export const digestOf = (value: string): string => createHash('sha256').update(value).digest('hex');

/** What a device sends of its next secret: the lowercase hex SHA-256 of that secret's text. */
export const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

/** A device's secret: 32 random bytes in base64url. */
export const isDeviceSecret = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

/** A long random secret, safe in a link. */
export const randomSecret = (): string => randomBytes(32).toString('base64url');

/** Six digits, every one of a million equally likely. */
export const randomDigits = (): string => String(randomInt(0, 1_000_000)).padStart(6, '0');

/** Same text, compared in constant time. */
export function sameText(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

/** The key a device sends (SPKI DER in base64url), or null when it is neither kind of device key. */
export function readPublicKey(given: unknown): DeviceKey | null {
  if (typeof given !== 'string' || given.length < 80 || given.length > KEY_TEXT_MAX || !/^[A-Za-z0-9_-]+$/.test(given)) return null;
  try {
    const key = createPublicKey({ key: Buffer.from(given, 'base64url'), format: 'der', type: 'spki' });
    const details = key.asymmetricKeyDetails;
    const algorithm =
      key.asymmetricKeyType === 'ec' && details?.namedCurve === 'prime256v1'
        ? ALGORITHM
        : key.asymmetricKeyType === 'rsa' && details?.modulusLength === 3072 && details.publicExponent === BigInt(65537)
          ? SEALED_ALGORITHM
          : null;
    return algorithm ? { key, algorithm, text: key.export({ format: 'der', type: 'spki' }).toString('base64url') } : null;
  } catch {
    return null;
  }
}

/**
 * The name a sealed device knows this server by: the host it connects to, in lower case, without a port. Its signatures
 * name it, and Orbit takes it from its own setting, never from a message. Null when it isn't set, or isn't a host name.
 */
export function serverName(): string | null {
  const name = (process.env.BRICK_DEVICE_HOST || '').trim().toLowerCase();
  return /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(name) ? name : null;
}

export type Purpose = 'start' | 'confirm' | 'signin' | 'bye' | 'wiped';

/**
 * What a device signs: a fixed first line, what the signature is for, then each value on its own line. A sealed device's
 * text has its own first line and names the server. A value with a line break in it is refused, so two different
 * requests can never read as the same text.
 */
export function signedText(purpose: Purpose, values: string[], server?: string): string {
  return [...(server ? ['universe-device:v2', purpose, server] : ['universe-device:v1', purpose]), ...values].join('\n');
}

/** Whether `signature` (base64url) is this key's signature of exactly these values. A sealed key's needs the server name. */
export function signedBy(device: DeviceKey, purpose: Purpose, values: string[], signature: unknown): boolean {
  if (typeof signature !== 'string' || values.some((value) => /[\r\n]/.test(value))) return false;
  const sealed = device.algorithm === SEALED_ALGORITHM;
  const server = sealed ? serverName() : null;
  if (sealed ? !server || signature.length !== SEALED_SIGNATURE : signature.length > 200) return false;
  try {
    const key = sealed ? { key: device.key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 } : device.key;
    return verify('sha256', Buffer.from(signedText(purpose, values, server ?? undefined)), key, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

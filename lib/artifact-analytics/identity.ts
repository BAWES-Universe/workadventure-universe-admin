import { createHmac } from 'node:crypto';
import { derivedKey } from '@/lib/encryption';

/** The link itself grants access. Only a purpose-specific, keyed digest may leave Orbit. */
export function artifactHash(id: string): string {
  return createHmac('sha256', derivedKey('artifact-analytics/v1')).update(id).digest('hex');
}

/**
 * What PostHog sees in place of a person. Keyed with its own HKDF label, so it cannot be reversed or joined to Orbit's User.id
 * without Orbit's key, and it is not the App hash's key (an App hash and a person hash can never be matched to each other).
 * The same person gives the same value everywhere, which is all counting people needs.
 */
export function personHash(userId: string): string {
  return createHmac('sha256', derivedKey('artifact-analytics-user/v1')).update(userId).digest('hex');
}

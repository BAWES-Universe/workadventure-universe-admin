import { createHmac } from 'node:crypto';
import { derivedKey } from '@/lib/encryption';

/** The link itself grants access. Only a purpose-specific, keyed digest may leave Orbit. */
export function artifactHash(id: string): string {
  return createHmac('sha256', derivedKey('artifact-analytics/v1')).update(id).digest('hex');
}

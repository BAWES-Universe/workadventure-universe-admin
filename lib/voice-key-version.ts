import { createHash } from 'node:crypto';

/**
 * Which key, address and region a person's voice key has now. Served with its credentials and named back by the report of a
 * call, so one made before an edit counts for nothing.
 */
export const voiceKeyVersion = (row: { adapter: string; apiKeyEncrypted: string | null; endpoint: string | null; region: string | null }): string =>
  createHash('sha256').update(JSON.stringify([row.adapter, row.apiKeyEncrypted ?? null, row.endpoint ?? null, row.region ?? null])).digest('hex').slice(0, 16);

import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { getAdapter } from '@/lib/app-adapter';

/**
 * Where Apps' events arrive, and the secret they are signed with. The provider sends the events of the whole project to one
 * address; Orbit registers its own the first time a Brick is set to wake and keeps the secret encrypted.
 */

export const APP_EVENTS_PATH = '/api/apps/events';
const SETTING_KEY = 'app-events';
// So a flood of unsigned requests does not become a flood of database reads
const KEEP_MS = 10_000;
let kept: { at: number; secret: string | null } | null = null;
/** How long the lock on the secret may be held, and how much of that the provider has. */
const HELD_MS = 100_000;
const ASK_MS = 70_000;

/** Our public address for events; null when Orbit has no https address of its own, and then nothing can arrive at once. */
export function appEventsUrl(): string | null {
  const base = (process.env.NEXT_PUBLIC_API_URL || process.env.ADMIN_API_URL || '').trim().replace(/\/+$/, '');
  return base.startsWith('https://') ? `${base}${APP_EVENTS_PATH}` : null;
}

export function forgetEventSecret(): void {
  kept = null;
}

export async function readEventSecret(): Promise<string | null> {
  if (kept && Date.now() - kept.at < KEEP_MS && !process.env.JEST_WORKER_ID) return kept.secret;
  const secret = (await readKept(prisma))?.secret ?? null;
  kept = { at: Date.now(), secret };
  return secret;
}

/** What is kept of the address: its secret, and the provider's id of it. Null when there is none that can be read. */
async function readKept(db: Prisma.TransactionClient | typeof prisma): Promise<{ id: string | null; secret: string } | null> {
  const row = await db.appSetting.findUnique({ where: { key: SETTING_KEY } });
  const value = row?.value as { id?: unknown; secret?: unknown } | null | undefined;
  if (typeof value?.secret !== 'string') return null;
  try {
    return { id: typeof value.id === 'string' ? value.id : null, secret: decryptApiKey(value.secret) };
  } catch {
    return null;
  }
}

/** Makes sure the provider sends events to us and that we hold the secret they are signed with. Throws when it can't. */
export async function ensureEventAddress(): Promise<void> {
  const adapter = getAdapter();
  const url = appEventsUrl();
  if (!adapter?.triggers || !url) throw new Error('Apps cannot send events here');
  const triggers = adapter.triggers;
  // One at a time: making a new secret ends the one before it, so what is kept must be the last one made
  await prisma.$transaction(
    async (tx) => {
      // Counted from before the wait for the lock: the provider must be done, with room to save, before this transaction is ended under it
      const until = Date.now() + ASK_MS;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${SETTING_KEY}))`;
      const made = await triggers.signingSecret(url, await readKept(tx), until);
      const value = { id: made.id, secret: encryptApiKey(made.secret) } as Prisma.InputJsonValue;
      await tx.appSetting.upsert({ where: { key: SETTING_KEY }, create: { key: SETTING_KEY, value }, update: { value } });
    },
    { maxWait: 10_000, timeout: HELD_MS },
  );
  forgetEventSecret();
}

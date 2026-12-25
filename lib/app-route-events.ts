import { createHash } from 'crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

type ReadDb = Pick<typeof prisma, 'appSetting'>;

// One append-only stream per Brick owner, plus one for the shared provider account.
// A stream key contains neither a person's name nor any provider/account identifier.
export const routeStream = (botId: string, ownerId: string) =>
  'app-route:' + createHash('sha256').update(JSON.stringify([botId, ownerId])).digest('hex') + ':';

export async function lastEvent(prefix: string, db: ReadDb = prisma) {
  return db.appSetting.findFirst({ where: { key: { startsWith: prefix } }, orderBy: { key: 'desc' }, select: { key: true, value: true, updatedAt: true } });
}

/** Serialize edits to the stream, including two actions based on the same card. */
export async function appendEvent(prefix: string, by: string | null, make: (prior: Awaited<ReturnType<typeof lastEvent>>, tx: Prisma.TransactionClient) => Promise<Prisma.InputJsonObject | null>, within?: Prisma.TransactionClient) {
  const append = async (tx: Prisma.TransactionClient) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${prefix}, 0))`;
    const prior = await lastEvent(prefix, tx);
    const value = await make(prior, tx);
    if (!value) return false;
    const version = BigInt(prior?.key.slice(prefix.length) ?? '0') + BigInt(1);
    const key = prefix + version.toString().padStart(20, '0');
    await tx.appSetting.create({ data: { key, value, updatedById: by } });
    return true;
  };
  return within ? append(within) : prisma.$transaction(append);
}

const PROVIDER = 'apps-provider-limit:';
export const PROVIDER_PAUSE = 'Quick connect is paused because the shared account reached its limit. Your own connections still work.';

/**
 * How long calls are held after the provider says its account is empty, before they are let through again. The first one refused
 * holds them all again; a refused call ran nothing and its room is given back. Nobody has to resume anything: adding to the balance is enough.
 */
export const PROVIDER_RETRY_MS = 15 * 60_000;

type Event = Awaited<ReturnType<typeof lastEvent>>;
const standing = (event: Event) => Boolean(event) && (event!.value as { paused?: unknown } | null)?.paused !== false;
const holding = (event: Event) => standing(event) && Date.now() - event!.updatedAt.getTime() < PROVIDER_RETRY_MS;

export async function providerPause(db: ReadDb = prisma) {
  const event = await lastEvent(PROVIDER, db);
  return event && holding(event) ? { revision: event.key, at: event.updatedAt.toISOString() } : null;
}

/** The warning for admins: it stays after calls are let through again, until an admin says the balance was added. */
export async function providerAlert() {
  const event = await lastEvent(PROVIDER);
  return event && standing(event) ? { revision: event.key, at: event.updatedAt.toISOString(), holding: holding(event) } : null;
}

/** The provider's own account is empty. A temporary 429 or a tool's error text is not this signal. */
export async function reportProviderLimit(within?: Prisma.TransactionClient) {
  // Said again while already holding, it changes nothing. Said again once calls were let through, it holds again
  await appendEvent(PROVIDER, null, async (last) => (holding(last) ? null : { paused: true }), within);
}

export async function resumeProvider(by: string, revision: string) {
  return appendEvent(PROVIDER, by, async (last) => last?.key === revision && (last.value as { paused?: boolean } | null)?.paused === true ? { paused: false } : null);
}

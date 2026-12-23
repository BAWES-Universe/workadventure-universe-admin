import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { getAdapter } from '@/lib/app-adapter';

/**
 * A ready-made App's sign-in is stored by the App company, under an account id a connection row names. When no row names it any
 * more (disconnected, replaced by a new sign-in, the person deleted) the database writes the id to `app_account_removals`, and it
 * is removed here: at once where someone is waiting, and by a timer until the company says it is gone. An account another
 * connection still names is left alone. Nothing is ever given up on; one that keeps failing is reported to Sentry.
 *
 * The waits double from a minute up to a day (capped exponential backoff, the usual way to retry a service that is down:
 * https://docs.cloud.google.com/storage/docs/retry-strategy).
 */

const MINUTE = 60_000;
const LONGEST_WAIT = 24 * 60 * MINUTE;
/** From this many failed tries on, each failure is reported. */
const LOUD_AFTER = 5;
const BATCH = 50;
/** How long someone who disconnects waits for the company before the timer takes over. */
const NOW_WAIT_MS = 5_000;

/** `removed`: gone at the company. `kept`: a connection still names it. `waiting`: left for a later try. `none`: nothing to do. */
export type RemovalOutcome = 'removed' | 'kept' | 'waiting' | 'none';

export async function removeQueuedAccount(providerAccountId: string, now: Date = new Date()): Promise<RemovalOutcome> {
  const row = await prisma.appAccountRemoval.findUnique({ where: { providerAccountId } });
  if (!row) return 'none';
  const adapter = getAdapter();
  // Apps are off on this Orbit (no key): kept as it is until they are on again
  if (!adapter?.endConnectedAccount) return 'waiting';
  const nextTryAt = new Date(now.getTime() + Math.min(LONGEST_WAIT, MINUTE * 2 ** Math.min(row.attempts, 11)));
  // Claimed by moving its next try on, so two Orbits do not make the same call
  const claimed = await prisma.appAccountRemoval.updateMany({ where: { providerAccountId, nextTryAt: row.nextTryAt }, data: { nextTryAt, attempts: { increment: 1 } } });
  if (claimed.count !== 1) return 'waiting';
  // Only the row as claimed is removed: the database may have written the account down again since
  const forget = () => prisma.appAccountRemoval.deleteMany({ where: { providerAccountId, nextTryAt } });
  if (await prisma.appConnection.count({ where: { providerAccountId } })) {
    await forget();
    return 'kept';
  }
  try {
    if (!(await adapter.endConnectedAccount(providerAccountId))) throw new Error('The App company did not remove the sign-in');
    await forget();
    return 'removed';
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 200) : 'unknown';
    await prisma.appAccountRemoval.updateMany({ where: { providerAccountId }, data: { lastError: message } });
    console.error('[Apps] A stored sign-in was not removed and will be tried again:', message);
    if (row.attempts + 1 >= LOUD_AFTER) Sentry.captureException(new Error('A stored App sign-in is still not removed'), { tags: { area: 'apps', step: 'account-removal' }, extra: { attempts: row.attempts + 1, message } });
    return 'waiting';
  }
}

/** For an account no connection row ever named (a key connection that was not saved), which the database therefore did not write down. */
export async function queueAccountRemoval(providerAccountId: string): Promise<void> {
  try {
    await prisma.appAccountRemoval.upsert({ where: { providerAccountId }, create: { providerAccountId }, update: { nextTryAt: new Date() } });
  } catch (error) {
    // The books did not answer: one direct try is all there is
    console.error('[Apps] Could not write down a sign-in to remove:', error instanceof Error ? error.message : 'unknown');
    await getAdapter()?.endConnectedAccount?.(providerAccountId).catch(() => false);
    return;
  }
  await removeAccountNow(providerAccountId);
}

/** Tries at once and waits only a few seconds: a company that cannot be reached never holds anyone up. Never throws. */
export async function removeAccountNow(providerAccountId: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    removeQueuedAccount(providerAccountId).catch((error) => console.error('[Apps] Could not remove a stored sign-in:', error instanceof Error ? error.message : 'unknown')),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, NOW_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
}

/** Every removal that is due, oldest first. */
export async function runAccountRemovals(now: Date = new Date()): Promise<void> {
  if (!getAdapter()?.endConnectedAccount) return;
  const due = await prisma.appAccountRemoval.findMany({ where: { nextTryAt: { lte: now } }, orderBy: { nextTryAt: 'asc' }, take: BATCH, select: { providerAccountId: true } });
  for (const { providerAccountId } of due) await removeQueuedAccount(providerAccountId, now);
}

const SLOT = Symbol.for('universe.apps.account-removal');
const slot = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

/** Starts the timer once for this process. It never keeps the process alive and never throws. */
export function startAppAccountRemovalSweep(): void {
  if (slot[SLOT]) return;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void runAccountRemovals()
      .catch((error) => console.error('[Apps] The sign-in removal sweep failed:', error instanceof Error ? error.message : 'unknown'))
      .finally(() => {
        running = false;
      });
  }, MINUTE);
  timer.unref?.();
  slot[SLOT] = timer;
}

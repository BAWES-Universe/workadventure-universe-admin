import * as Sentry from '@sentry/nextjs';
import type { AppAccountRemoval, Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { AdapterError, getAdapter } from '@/lib/app-adapter';
import type { ReadyMadeAdapter } from '@/lib/app-adapter/types';

/**
 * A ready-made App's sign-in is stored by the App company, under an account id a connection row names. When no row names it any
 * more (disconnected, replaced by a new sign-in, the person deleted) the database writes the id to `app_account_removals`, and it
 * is removed here: at once where someone is waiting, and by a timer until the company says it is gone. An account another
 * connection still names is left alone.
 *
 * A removal holds a database connection while the company answers (30 seconds at most), so a process runs only a few at once.
 * The others stay written down, still due, for the timer.
 *
 * An account is removed only by the server that made it. The connection records that server's public address
 * (`account_made_by`). Connections from before it was recorded, and accounts at the company older than that, count as made by
 * Universe's own Orbit (`PRODUCTION`), and no other server removes them.
 *
 * A sign-in made inside a chat has no connection row. So a disconnect also lists the person's accounts at that App as they were when
 * they disconnected, and removes those no row names that this server made: one made at a moment it passed a chat's sign-in step on,
 * or older than `recordedSince`. A sign-in step that no account was made near, with an account nobody can explain made after it, is
 * not guessed at: nothing more is removed for it, the step stays written down, the search stops for a person to look, and it is
 * reported once. An account near a step of this server and one of another is left for a person too. A step no account answered for is
 * kept for a day: the company may make its account after the look, and the next disconnect then removes it or reports it.
 *
 * What was made under another address stays written down, stopped as `other_server`, and is reported once.
 *
 * The waits double from a minute up to a day (capped exponential backoff, the usual way to retry a service that is down:
 * https://docs.cloud.google.com/storage/docs/retry-strategy). A request the company calls wrong (400) is not sent again: a person
 * has to look. Each account that keeps failing is reported to Sentry once.
 */

const MINUTE = 60_000;
const LONGEST_WAIT = 24 * 60 * MINUTE;
/** A failure is reported from this many failed tries on (at once when a person is needed). */
const LOUD_AFTER = 5;
const BATCH = 50;
/** Removals one process runs at once: well under the database pool (node-postgres' default is 10), which everything else shares. */
const REMOVALS_AT_ONCE = 3;
const RUNNING = Symbol.for('universe.apps.account-removals-running');
const counts = globalThis as unknown as Record<symbol, number | undefined>;
/** How long someone who disconnects waits for the company before the timer takes over. */
const NOW_WAIT_MS = 5_000;
/** How far the company's clock and ours may differ: Kerberos' default allowed clock skew (RFC 4120, section 8.2). */
const CLOCK_SKEW = 5 * MINUTE;
/** How long before a disconnect a chat's sign-in step may still get its account after the look: the longest wait used here. */
const LATE_ACCOUNT = LONGEST_WAIT;
const SINCE_KEY = 'apps:accounts-recorded-since';
/** The public address of Universe's own Orbit (.env.example). */
const PRODUCTION = 'https://orbit.bawes.net';
const CHAT_SIGN_IN_TOOL = 'COMPOSIO_MANAGE_CONNECTIONS';

/** This server's public address, or null when it does not know it. */
export function thisServer(): string | null {
  try {
    const url = new URL((process.env.NEXT_PUBLIC_API_URL || process.env.ADMIN_API_URL || '').trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * On Universe's own Orbit, since when accounts have had their server recorded: written once (at start, or the first time it is
 * needed). Null on every other server, which takes nothing stored before that.
 */
export async function recordedSince(): Promise<Date | null> {
  if (thisServer() !== PRODUCTION) return null;
  await prisma.appSetting.createMany({ data: [{ key: SINCE_KEY, value: { since: new Date().toISOString() } }], skipDuplicates: true });
  const row = await prisma.appSetting.findUnique({ where: { key: SINCE_KEY } });
  const since = (row?.value as { since?: string } | undefined)?.since;
  return since ? new Date(since) : null;
}

/**
 * The lock connecting holds from before the account is made until the row naming it is saved (lib/app-adapter/ready-made.ts), held to
 * the end of the transaction: one person's connect of one App at a time, and no removal of theirs while it is part-way.
 */
export async function lockConnect(tx: Prisma.TransactionClient, ownerId: string, toolkit: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ready-made:${ownerId}:${toolkit}`}, 0))`;
}

const nextTry = (attempts: number, now: Date) => new Date(now.getTime() + Math.min(LONGEST_WAIT, MINUTE * 2 ** Math.min(attempts, 11)));

/** What a failed try leaves: the words of it, whether a person is needed, and whether this failure is the one to report. */
function failure(error: unknown, attempts: number) {
  const message = error instanceof Error ? error.message.slice(0, 200) : 'unknown';
  const needsPerson = error instanceof AdapterError && error.status === 400;
  console.error(needsPerson ? '[Apps] The App company refused to remove a stored sign-in; a person has to look:' : '[Apps] A stored sign-in was not removed and will be tried again:', message);
  return { message, needsPerson, report: needsPerson || attempts >= LOUD_AFTER };
}

function report(step: 'account-removal' | 'account-search', attempts: number, message: string, needsPerson: boolean): void {
  Sentry.captureException(new Error('A stored App sign-in is still not removed'), { tags: { area: 'apps', step }, extra: { attempts, message, needsPerson } });
}

/** Reports a removal or a search once, however many times it fails or is looked at again. */
async function reportRemoval(providerAccountId: string, now: Date, attempts: number, message: string, needsPerson: boolean): Promise<void> {
  const { count } = await prisma.appAccountRemoval.updateMany({ where: { providerAccountId, reportedAt: null }, data: { reportedAt: now } });
  if (count === 1) report('account-removal', attempts, message, needsPerson);
}

async function reportSearch(ownerId: string, toolkit: string, now: Date, attempts: number, message: string, needsPerson: boolean): Promise<void> {
  const { count } = await prisma.appAccountSearch.updateMany({ where: { ownerId, toolkit, reportedAt: null }, data: { reportedAt: now } });
  if (count === 1) report('account-search', attempts, message, needsPerson);
}

const ANOTHER_ADDRESS = 'Made under another server address; a person has to look';
const UNMATCHED = 'A chat sign-in step could not be matched to an account; a person has to look';

/** `removed`: gone at the company. `kept`: still named, or not this server's to remove. `waiting`: left for later. `none`: nothing to do. */
export type RemovalOutcome = 'removed' | 'kept' | 'waiting' | 'none';

export async function removeQueuedAccount(providerAccountId: string, now: Date = new Date()): Promise<RemovalOutcome> {
  const row = await prisma.appAccountRemoval.findUnique({ where: { providerAccountId } });
  if (!row) return 'none';
  if (row.stopped) return 'waiting';
  const adapter = getAdapter();
  const self = thisServer();
  // Apps are off on this Orbit (no key), or it does not know its own address: kept as it is until that changes
  if (!adapter?.endConnectedAccount || !self) return 'waiting';
  // As many as may run are running: not claimed, so it is still due
  if ((counts[RUNNING] ?? 0) >= REMOVALS_AT_ONCE) return 'waiting';
  counts[RUNNING] = (counts[RUNNING] ?? 0) + 1;
  try {
    return await removeClaimed(row, adapter, self, now);
  } finally {
    counts[RUNNING] -= 1;
  }
}

async function removeClaimed(row: AppAccountRemoval, adapter: ReadyMadeAdapter, self: string, now: Date): Promise<RemovalOutcome> {
  const { providerAccountId } = row;
  const nextTryAt = nextTry(row.attempts, now);
  // Claimed by moving its next try on, so two processes do not make the same call
  const claimed = await prisma.appAccountRemoval.updateMany({ where: { providerAccountId, nextTryAt: row.nextTryAt }, data: { nextTryAt, attempts: { increment: 1 } } });
  if (claimed.count !== 1) return 'waiting';
  // Only the row as claimed is changed: the database may have written the account down again since
  const asClaimed = { providerAccountId, nextTryAt };
  try {
    // Whether a row names it is asked, and it is removed, while no connect of theirs can be saving one that does
    const outcome = await prisma.$transaction(
      async (tx) => {
        if (row.ownerId && row.toolkit) await lockConnect(tx, row.ownerId, row.toolkit);
        if (await tx.appConnection.count({ where: { providerAccountId } })) return 'named' as const;
        // Nothing recorded: stored before addresses were
        if ((row.madeBy ?? PRODUCTION) !== self) return 'elsewhere' as const;
        if (!(await adapter.endConnectedAccount!(providerAccountId))) throw new Error('The App company did not remove the sign-in');
        return 'removed' as const;
      },
      { maxWait: 15_000, timeout: 90_000 },
    );
    if (outcome === 'elsewhere') {
      await prisma.appAccountRemoval.updateMany({ where: asClaimed, data: { stopped: 'other_server' } });
      await reportRemoval(providerAccountId, now, row.attempts + 1, ANOTHER_ADDRESS, true);
      return 'kept';
    }
    await prisma.appAccountRemoval.deleteMany({ where: asClaimed });
    return outcome === 'named' ? 'kept' : 'removed';
  } catch (error) {
    const failed = failure(error, row.attempts + 1);
    await prisma.appAccountRemoval.updateMany({ where: asClaimed, data: { lastError: failed.message, ...(failed.needsPerson ? { stopped: 'needs_person' } : {}) } });
    if (failed.report) await reportRemoval(providerAccountId, now, row.attempts + 1, failed.message, failed.needsPerson);
    return 'waiting';
  }
}

/** Looks through a disconnected person's accounts at one App for sign-ins no connection names that this server made, and removes them. */
export async function searchAccounts(ownerId: string, toolkit: string, now: Date = new Date(), besides: string | null = null): Promise<void> {
  const row = await prisma.appAccountSearch.findUnique({ where: { ownerId_toolkit: { ownerId, toolkit } } });
  const adapter = getAdapter();
  const self = thisServer();
  if (!row || row.stopped || !adapter?.listAccounts || !self) return;
  const nextTryAt = nextTry(row.attempts, now);
  const claimed = await prisma.appAccountSearch.updateMany({ where: { ownerId, toolkit, nextTryAt: row.nextTryAt }, data: { nextTryAt, attempts: { increment: 1 } } });
  if (claimed.count !== 1) return;
  const asClaimed = { ownerId, toolkit, nextTryAt };
  let found: string[];
  try {
    // A list read page by page can name one sign-in twice: it is one sign-in, and answers for one step. Two times for one sign-in
    // cannot both be right, so it is given none and left for a person
    const byId = new Map<string, { id: string; createdAt: number | null }>();
    const conflicting = new Set<string>();
    for (const account of await adapter.listAccounts({ person: ownerId, toolkit })) {
      const seen = byId.get(account.id);
      if (seen && seen.createdAt !== account.createdAt) conflicting.add(account.id);
      byId.set(account.id, conflicting.has(account.id) ? { id: account.id, createdAt: null } : account);
    }
    const accounts = [...byId.values()];
    const since = await recordedSince();
    // Only what was there when they disconnected: what they sign in to afterwards is in use
    const upTo = row.createdAt;
    const chats = await prisma.appChatSignIn.findMany({ where: { ownerId, toolkit, at: { lte: upTo } }, select: { id: true, at: true, madeBy: true } });
    const near = (createdAt: number, at: Date) => Math.abs(createdAt - at.getTime()) <= CLOCK_SKEW;
    const named = new Set(
      (await prisma.appConnection.findMany({ where: { providerAccountId: { in: accounts.map((account) => account.id) } }, select: { providerAccountId: true } })).map((connection) => connection.providerAccountId),
    );
    // One already written down (the disconnected connection's own) is left to its own removal
    const known = new Set(
      (await prisma.appAccountRemoval.findMany({ where: { providerAccountId: { in: accounts.map((account) => account.id) } }, select: { providerAccountId: true } })).map((removal) => removal.providerAccountId),
    );
    // There when they disconnected, and named by no connection and no removal
    const loose = accounts.filter(({ id, createdAt }) => id !== besides && !named.has(id) && !known.has(id) && (createdAt === null || createdAt <= upTo.getTime()));
    const mine = chats.filter((chat) => chat.madeBy === self);
    const theirs = chats.filter((chat) => chat.madeBy !== self);
    const nearAny = (steps: typeof chats, createdAt: number | null) => createdAt !== null && steps.some((chat) => near(createdAt, chat.at));
    // Near a step of this server and one of another: which of the two made it is not known
    const contested = new Set(loose.filter(({ createdAt }) => nearAny(mine, createdAt) && nearAny(theirs, createdAt)).map((account) => account.id));
    found = loose
      .filter(({ createdAt }) => createdAt !== null && !nearAny(theirs, createdAt) && ((since && createdAt < since.getTime()) || nearAny(mine, createdAt)))
      .map((account) => account.id);
    // Each account answers for one step at most: two steps close together must not both be settled by one account while the other's is
    // made late. The newest step is given its account first (the latest one near it), so what is left over is judged from the earliest
    const free = loose.flatMap(({ createdAt }) => (createdAt === null ? [] : [createdAt])).sort((a, b) => b - a);
    const unmatched = [...mine]
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .filter((chat) => {
        const at = free.findIndex((createdAt) => near(createdAt, chat.at));
        if (at < 0) return true;
        free.splice(at, 1);
        return false;
      });
    // Steps left without one, and accounts left over that could be theirs (made after, or at an unknown time): the company may have
    // made one late. An account a connection or a removal already names is not a step's match. Nothing more is removed on a guess
    const uncertain = loose.filter(
      ({ id, createdAt }) => contested.has(id) || conflicting.has(id) || (!found.includes(id) && unmatched.some((chat) => createdAt === null || createdAt >= chat.at.getTime() - CLOCK_SKEW)),
    );
    // Every step stays written down for whoever looks: which account answers which step is not known. Otherwise a recent step that
    // got no account stays, so one made after this look is not forgotten
    const awaited = unmatched.filter((chat) => upTo.getTime() - chat.at.getTime() <= LATE_ACCOUNT);
    const kept = new Set((uncertain.length > 0 ? mine : awaited).map((chat) => chat.id));
    const unsure = uncertain.length > 0 ? `${UNMATCHED}: ${uncertain.map((account) => account.id).join(' ')}` : null;
    const elsewhere = theirs.length > 0;
    // All or nothing: a stop part way leaves the search as it was, so the next look does not take its own queued accounts for named ones
    await prisma.$transaction([
      prisma.appAccountRemoval.createMany({ data: found.map((providerAccountId) => ({ providerAccountId, madeBy: self, ownerId, toolkit })), skipDuplicates: true }),
      prisma.appChatSignIn.deleteMany({ where: { id: { in: mine.filter((chat) => !kept.has(chat.id)).map((chat) => chat.id) } } }),
      elsewhere
        ? // Both can hold at once: the accounts to check are written down with it
          prisma.appAccountSearch.updateMany({ where: asClaimed, data: { stopped: 'other_server', ...(unsure ? { lastError: `${ANOTHER_ADDRESS}. ${unsure}` } : {}) } })
        : unsure
          ? prisma.appAccountSearch.updateMany({ where: asClaimed, data: { stopped: 'needs_person', lastError: unsure } })
          : prisma.appAccountSearch.deleteMany({ where: asClaimed }),
    ]);
    if (elsewhere) await reportSearch(ownerId, toolkit, now, row.attempts + 1, unsure ? `${ANOTHER_ADDRESS}. ${UNMATCHED}` : ANOTHER_ADDRESS, true);
    else if (unsure) await reportSearch(ownerId, toolkit, now, row.attempts + 1, UNMATCHED, true);
  } catch (error) {
    const failed = failure(error, row.attempts + 1);
    await prisma.appAccountSearch.updateMany({ where: asClaimed, data: { lastError: failed.message, ...(failed.needsPerson ? { stopped: 'needs_person' } : {}) } });
    if (failed.report) await reportSearch(ownerId, toolkit, now, row.attempts + 1, failed.message, failed.needsPerson);
    return;
  }
  for (const providerAccountId of found) await removeQueuedAccount(providerAccountId);
}

/**
 * Written before a call to the App link that can start a sign-in inside a chat, so that a later disconnect knows the account made
 * then was made by this server.
 */
export async function noteChatSignIn(ownerId: string, toolkit: string, tools: readonly string[]): Promise<void> {
  const self = thisServer();
  if (!self) return;
  // One for each such call, also inside one batch: each may make its own account
  const at = new Date();
  const steps = tools.filter((tool) => tool.trim().toUpperCase() === CHAT_SIGN_IN_TOOL).map(() => ({ ownerId, toolkit, madeBy: self, at }));
  if (steps.length > 0) await prisma.appChatSignIn.createMany({ data: steps });
}

/** For an account no connection row ever named (a key connection that was not saved), which the database therefore did not write down. */
export async function queueAccountRemoval(providerAccountId: string): Promise<void> {
  try {
    await prisma.appAccountRemoval.upsert({ where: { providerAccountId }, create: { providerAccountId, madeBy: thisServer() }, update: { nextTryAt: new Date() } });
  } catch (error) {
    // The books did not answer: one direct try is all there is
    console.error('[Apps] Could not write down a sign-in to remove:', error instanceof Error ? error.message : 'unknown');
    await getAdapter()?.endConnectedAccount?.(providerAccountId).catch(() => false);
    return;
  }
  await removeAccountNow(providerAccountId);
}

/** Tries at once and waits only a few seconds: a company that cannot be reached never holds anyone up. Never throws. */
async function briefly(work: Promise<unknown>[]): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(work.map((one) => one.catch((error) => console.error('[Apps] Could not remove a stored sign-in:', error instanceof Error ? error.message : 'unknown')))),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, NOW_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
}

export async function removeAccountNow(providerAccountId: string): Promise<void> {
  await briefly([removeQueuedAccount(providerAccountId)]);
}

/** What a disconnect removes at once: the connection's own account, and the person's others at that App that nothing names. */
export async function removeAfterDisconnect(ownerId: string, toolkit: string | null, providerAccountId: string | null): Promise<void> {
  await briefly([...(providerAccountId ? [removeQueuedAccount(providerAccountId)] : []), ...(toolkit ? [searchAccounts(ownerId, toolkit, new Date(), providerAccountId)] : [])]);
}

/** Every search and removal that is due, oldest first. */
export async function runAccountRemovals(now: Date = new Date()): Promise<void> {
  if (!getAdapter()?.endConnectedAccount) return;
  const due = { nextTryAt: { lte: now }, stopped: null };
  const searches = await prisma.appAccountSearch.findMany({ where: due, orderBy: { nextTryAt: 'asc' }, take: BATCH, select: { ownerId: true, toolkit: true } });
  for (const { ownerId, toolkit } of searches) await searchAccounts(ownerId, toolkit, now);
  const removals = await prisma.appAccountRemoval.findMany({ where: due, orderBy: { nextTryAt: 'asc' }, take: BATCH, select: { providerAccountId: true } });
  for (const { providerAccountId } of removals) await removeQueuedAccount(providerAccountId, now);
}

const SLOT = Symbol.for('universe.apps.account-removal');
const slot = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

/** Starts the timer once for this process. It never keeps the process alive and never throws. */
export function startAppAccountRemovalSweep(): void {
  if (slot[SLOT]) return;
  // Recorded at start, not only when first needed, so it is there before anything else reads this database
  void recordedSince().catch((error) => console.error('[Apps] Could not record this server for stored sign-ins:', error instanceof Error ? error.message : 'unknown'));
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

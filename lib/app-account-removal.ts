import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { AdapterError, getAdapter } from '@/lib/app-adapter';

/**
 * A ready-made App's sign-in is stored by the App company, under an account id a connection row names. When no row names it any
 * more (disconnected, replaced by a new sign-in, the person deleted) the database writes the id to `app_account_removals`, and it
 * is removed here: at once where someone is waiting, and by a timer until the company says it is gone. An account another
 * connection still names is left alone.
 *
 * An account is removed only by the server that made it. The connection records that server's public address
 * (`account_made_by`). Connections from before it was recorded, and accounts at the company older than that, count as made by the
 * first public server that ran this on this database (`accountHome`).
 *
 * A sign-in made inside a chat has no connection row. So a disconnect also lists the person's accounts at that App, and removes
 * those no row names that this server made: one made at a moment it passed a chat's sign-in step on, or older than `accountHome`.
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
/** How long someone who disconnects waits for the company before the timer takes over. */
const NOW_WAIT_MS = 5_000;
/** How far the company's clock and ours may differ: Kerberos' default allowed clock skew (RFC 4120, section 8.2). */
const CLOCK_SKEW = 5 * MINUTE;
const HOME_KEY = 'apps:account-home';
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

/** A server others can reach over https: only such a one can be the home of what was stored before addresses were recorded. */
function isPublic(address: string): boolean {
  const { protocol, hostname } = new URL(address);
  return protocol === 'https:' && !/(^|\.)localhost$|^127\.|^\[::1\]$/.test(hostname);
}

/** The first public server that ran this on this database, and when. Written once (at start, or the first time it is needed). */
export async function accountHome(): Promise<{ address: string; since: Date } | null> {
  const self = thisServer();
  if (self && isPublic(self)) {
    await prisma.appSetting.createMany({ data: [{ key: HOME_KEY, value: { address: self, since: new Date().toISOString() } }], skipDuplicates: true });
  }
  const row = await prisma.appSetting.findUnique({ where: { key: HOME_KEY } });
  const value = row?.value as { address?: string; since?: string } | undefined;
  return value?.address && value.since ? { address: value.address, since: new Date(value.since) } : null;
}

async function madeHere(madeBy: string | null): Promise<boolean> {
  const self = thisServer();
  if (!self) return false;
  return madeBy !== null ? madeBy === self : (await accountHome())?.address === self;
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

/** `removed`: gone at the company. `kept`: still named, or not this server's to remove. `waiting`: left for later. `none`: nothing to do. */
export type RemovalOutcome = 'removed' | 'kept' | 'waiting' | 'none';

export async function removeQueuedAccount(providerAccountId: string, now: Date = new Date()): Promise<RemovalOutcome> {
  const row = await prisma.appAccountRemoval.findUnique({ where: { providerAccountId } });
  if (!row) return 'none';
  if (row.stopped) return 'waiting';
  const adapter = getAdapter();
  // Apps are off on this Orbit (no key), or it does not know its own address: kept as it is until that changes
  if (!adapter?.endConnectedAccount || !thisServer()) return 'waiting';
  const nextTryAt = nextTry(row.attempts, now);
  // Claimed by moving its next try on, so two processes do not make the same call
  const claimed = await prisma.appAccountRemoval.updateMany({ where: { providerAccountId, nextTryAt: row.nextTryAt }, data: { nextTryAt, attempts: { increment: 1 } } });
  if (claimed.count !== 1) return 'waiting';
  // Only the row as claimed is changed: the database may have written the account down again since
  const asClaimed = { providerAccountId, nextTryAt };
  const forget = () => prisma.appAccountRemoval.deleteMany({ where: asClaimed });
  if (await prisma.appConnection.count({ where: { providerAccountId } })) {
    await forget();
    return 'kept';
  }
  if (!(await madeHere(row.madeBy))) {
    await prisma.appAccountRemoval.updateMany({ where: asClaimed, data: { stopped: 'other_server' } });
    return 'kept';
  }
  try {
    if (!(await adapter.endConnectedAccount(providerAccountId))) throw new Error('The App company did not remove the sign-in');
    await forget();
    return 'removed';
  } catch (error) {
    const failed = failure(error, row.attempts + 1);
    await prisma.appAccountRemoval.updateMany({ where: asClaimed, data: { lastError: failed.message, ...(failed.needsPerson ? { stopped: 'needs_person' } : {}) } });
    if (failed.report && (await prisma.appAccountRemoval.updateMany({ where: { providerAccountId, reportedAt: null }, data: { reportedAt: now } })).count === 1) {
      report('account-removal', row.attempts + 1, failed.message, failed.needsPerson);
    }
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
    const accounts = await adapter.listAccounts({ person: ownerId, toolkit });
    const home = await accountHome();
    const chats = await prisma.appChatSignIn.findMany({ where: { ownerId, toolkit, madeBy: self }, select: { at: true } });
    const named = new Set(
      (await prisma.appConnection.findMany({ where: { providerAccountId: { in: accounts.map((account) => account.id) } }, select: { providerAccountId: true } })).map((connection) => connection.providerAccountId),
    );
    // One already written down (the disconnected connection's own) is left to its own removal
    const known = new Set(
      (await prisma.appAccountRemoval.findMany({ where: { providerAccountId: { in: accounts.map((account) => account.id) } }, select: { providerAccountId: true } })).map((removal) => removal.providerAccountId),
    );
    found = accounts
      .filter(({ id, createdAt }) => {
        if (id === besides || named.has(id) || known.has(id) || createdAt === null) return false;
        if (home?.address === self && createdAt < home.since.getTime()) return true;
        return chats.some((chat) => Math.abs(createdAt - chat.at.getTime()) <= CLOCK_SKEW);
      })
      .map((account) => account.id);
    // Written down before the search is forgotten, so a stop here loses nothing
    await prisma.appAccountRemoval.createMany({ data: found.map((providerAccountId) => ({ providerAccountId, madeBy: self })), skipDuplicates: true });
    await prisma.appChatSignIn.deleteMany({ where: { ownerId, toolkit, madeBy: self, at: { lte: row.createdAt } } });
    await prisma.appAccountSearch.deleteMany({ where: asClaimed });
  } catch (error) {
    const failed = failure(error, row.attempts + 1);
    await prisma.appAccountSearch.updateMany({ where: asClaimed, data: { lastError: failed.message, ...(failed.needsPerson ? { stopped: 'needs_person' } : {}) } });
    if (failed.report && (await prisma.appAccountSearch.updateMany({ where: { ownerId, toolkit, reportedAt: null }, data: { reportedAt: now } })).count === 1) {
      report('account-search', row.attempts + 1, failed.message, failed.needsPerson);
    }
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
  if (!self || !tools.some((tool) => tool.trim().toUpperCase() === CHAT_SIGN_IN_TOOL)) return;
  await prisma.appChatSignIn.create({ data: { ownerId, toolkit, madeBy: self, at: new Date() } });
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
  void accountHome().catch((error) => console.error('[Apps] Could not record this server for stored sign-ins:', error instanceof Error ? error.message : 'unknown'));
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

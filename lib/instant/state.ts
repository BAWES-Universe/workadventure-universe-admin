import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { readInstantLimits, type InstantLimits } from '@/lib/instant/values';

/**
 * What a super admin set for Instant, and whether it has stopped itself. Both live in the app's own settings table, never in code,
 * so nothing about how much may be spent is hardcoded and a stop is one row that every run reads first. Nobody stops Instant by hand:
 * it stops on a fault and comes back by itself (`lib/instant/recover`). A stop made by hand before the buttons were removed (`manual`)
 * stays until a super admin starts it again.
 */

const LIMITS_KEY = 'instant-limits';
const STATE_KEY = 'instant-state';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

type SettingsDb = Pick<typeof prisma, 'appSetting'>;

/** The limits as saved. A read that fails reads as empty (so nothing runs): never a reason to spend. */
export async function getInstantLimits(db: SettingsDb = prisma): Promise<InstantLimits> {
  try {
    const row = await db.appSetting.findUnique({ where: { key: LIMITS_KEY } });
    return readInstantLimits(row?.value);
  } catch (error) {
    console.error('[Instant] Could not read the limits:', error instanceof Error ? error.message : 'unknown');
    return readInstantLimits(null);
  }
}

/**
 * The limits as saved, or a throw when they could not be read. getInstantLimits reads a failure as empty (right for Instant: nothing runs), which a
 * caller that must tell "no numbers are set" from "the read failed" cannot use: an empty answer there would read as "no bound".
 */
export async function getInstantLimitsStrict(db: SettingsDb = prisma): Promise<InstantLimits> {
  const row = await db.appSetting.findUnique({ where: { key: LIMITS_KEY } });
  return readInstantLimits(row?.value);
}

/** Saves a change on top of what is saved (only the names it carries change; null empties one) and returns all of them. */
export async function saveInstantLimits(change: Partial<Record<keyof InstantLimits, number | null>>, userId: string): Promise<InstantLimits> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('instant:limits'))`;
    const row = await tx.appSetting.findUnique({ where: { key: LIMITS_KEY } });
    const saved = isRecord(row?.value) ? row.value : {};
    const next: Record<string, unknown> = { ...saved };
    for (const [key, value] of Object.entries(change)) {
      if (value === null) delete next[key];
      else next[key] = value;
    }
    const value = next as Prisma.InputJsonValue;
    await tx.appSetting.upsert({ where: { key: LIMITS_KEY }, create: { key: LIMITS_KEY, value, updatedById: userId }, update: { value, updatedById: userId } });
    return readInstantLimits(next);
  });
}

export interface InstantPause {
  paused: boolean;
  /** A fixed word for why: failure_rate, price_over_top, price_drift, provider_empty, or `manual` (made by hand, before the buttons went). */
  reason: string | null;
  at: string | null;
  /** Set when a try to come back did not work out: the next one is not made before this. */
  retryAt?: string | null;
  /** When it last came back: the failure rate only counts runs that finished after this. */
  resumedAt?: string | null;
  /** How many stops in a row were for over-price runs or too many failures, and when the last was counted: each one doubles the wait. */
  strikes?: number;
  struckAt?: string | null;
  /** While stopped: when this run of empty-balance stops began, when tries in between have run nothing. */
  since?: string | null;
  /** While back after an empty balance: when it first ran out. Nothing has shown the balance is filled until a run works. */
  emptySince?: string | null;
}

/** A stop this long after the last counted one is the first again. */
const STRIKES_FORGOTTEN_MS = 7 * 24 * 60 * 60 * 1000;

const struck = (value: { strikes?: unknown; struckAt?: unknown }): Pick<InstantPause, 'strikes' | 'struckAt'> =>
  typeof value.strikes === 'number' && typeof value.struckAt === 'string' ? { strikes: value.strikes, struckAt: value.struckAt } : {};

/** A stop for one of these comes back only once the price list is read and no price is higher than the table's. */
export const isPriceFault = (reason: string | null): boolean => reason === 'price_over_top' || reason === 'price_drift';

export async function getInstantPause(db: SettingsDb = prisma): Promise<InstantPause> {
  try {
    const row = await db.appSetting.findUnique({ where: { key: STATE_KEY } });
    const value = isRecord(row?.value) ? row.value : {};
    if (value.paused !== true) return { paused: false, reason: null, at: null, resumedAt: typeof value.resumedAt === 'string' ? value.resumedAt : null, ...(typeof value.emptySince === 'string' ? { emptySince: value.emptySince } : {}), ...struck(value) };
    return { paused: true, reason: typeof value.reason === 'string' ? value.reason : 'unknown', at: typeof value.at === 'string' ? value.at : null, retryAt: typeof value.retryAt === 'string' ? value.retryAt : null, ...(typeof value.since === 'string' ? { since: value.since } : {}), ...struck(value) };
  } catch (error) {
    // A pause that cannot be read is a pause: nothing runs on a guess
    console.error('[Instant] Could not read the pause:', error instanceof Error ? error.message : 'unknown');
    return { paused: true, reason: 'unreadable', at: null };
  }
}

/**
 * Stops Instant (new runs only: runs already going finish and are settled). The first reason stands until it comes back, except
 * that a price fault takes over: it is the one that must be cleared before Instant may come back, and it starts the wait again.
 */
export async function pauseInstant(reason: string, userId: string | null = null, within?: Prisma.TransactionClient, ifResumedAt?: string | null, ranAt?: Date): Promise<InstantPause> {
  // Called from inside a transaction, it uses that one: a second connection from the pool is never taken while one is held
  const pause = async (tx: Prisma.TransactionClient): Promise<InstantPause> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('instant:state'))`;
    const current = await getInstantPause(tx);
    // One made by hand stays as it is until a super admin starts it again: no fault takes it over and lets it lift by itself
    if (current.paused && (current.reason === 'manual' || !isPriceFault(reason))) return current;
    // Decided from what was read before a resume: the resume came later and wins (see evaluatePause)
    if (ifResumedAt !== undefined && (current.resumedAt ?? null) !== ifResumedAt) return current;
    const at = new Date();
    // Strikes older than a week are forgotten, whatever this stop is for
    const recent = !!current.struckAt && at.getTime() - Date.parse(current.struckAt) < STRIKES_FORGOTTEN_MS;
    let count = recent ? struck(current) : {};
    if (reason === 'price_over_top' || reason === 'failure_rate') {
      const before = recent ? (current.strikes ?? 0) : 0;
      // Runs of one fault settle one after another, some during another stop or after it came back: a run that went out before the
      // last counted stop is that stop's, counted once
      const same = before > 0 && ((current.paused && current.reason === reason) || (!!ranAt && ranAt.getTime() <= Date.parse(current.struckAt as string)));
      count = same ? struck(current) : { strikes: before + 1, struckAt: at.toISOString() };
    }
    // An empty balance that no run has disproved since the last try is the same stop, and keeps when it began
    const still = reason === 'provider_empty' && !current.paused && current.emptySince && current.resumedAt && (await tx.instantRun.count({ where: { state: 'succeeded', finishedAt: { gte: new Date(current.resumedAt) } } })) === 0;
    const state = { paused: true, reason, at: at.toISOString(), ...(still ? { since: current.emptySince as string } : {}), ...count };
    const value = state as Prisma.InputJsonValue;
    await tx.appSetting.upsert({ where: { key: STATE_KEY }, create: { key: STATE_KEY, value, updatedById: userId }, update: { value, updatedById: userId } });
    console.error(`[Instant] Paused: ${reason}`);
    return state;
  };
  return within ? pause(within) : prisma.$transaction(pause);
}

/**
 * Takes the one try to bring Instant back: true for a single caller once its wait is over, and pushes the next try `waitMinutes`
 * on, so asks that arrive together never all check at once, and a try that fails or dies is simply made again later.
 */
export async function claimInstantRetry(pause: InstantPause, now: Date, waitMinutes: number): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('instant:state'))`;
    const current = await getInstantPause(tx);
    if (!current.paused || current.at !== pause.at || current.reason !== pause.reason || (current.retryAt ?? null) !== (pause.retryAt ?? null)) return false;
    const value = { paused: true, reason: current.reason, at: current.at, retryAt: new Date(now.getTime() + waitMinutes * 60_000).toISOString(), ...(current.since ? { since: current.since } : {}), ...struck(current) } as Prisma.InputJsonValue;
    await tx.appSetting.update({ where: { key: STATE_KEY }, data: { value } });
    return true;
  });
}

/**
 * Start was pressed on a stop made by hand, but a price does not check out: it becomes a price stop, which comes back by itself
 * once a price read is clean. A fault found while it was held by hand was never written down, so this is where it is caught.
 */
export async function handStopToPriceFault(userId: string, seen: InstantPause): Promise<InstantPause> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('instant:state'))`;
    const current = await getInstantPause(tx);
    if (!current.paused || current.at !== seen.at || current.reason !== seen.reason) return current;
    const state = { paused: true, reason: 'price_drift', at: new Date().toISOString(), ...struck(current) };
    const value = state as Prisma.InputJsonValue;
    await tx.appSetting.update({ where: { key: STATE_KEY }, data: { value, updatedById: userId } });
    console.error('[Instant] Paused: price_drift');
    return state;
  });
}

/**
 * Instant comes back. With `only`, just the stop that was looked at is lifted: one that landed since stays.
 */
export async function resumeInstant(userId: string | null = null, only?: InstantPause, now: Date = new Date()): Promise<InstantPause> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('instant:state'))`;
    const current = await getInstantPause(tx);
    if (only && (!current.paused || current.at !== only.at || current.reason !== only.reason)) return current;
    const emptySince = current.paused ? (current.reason === 'provider_empty' ? (current.since ?? current.at) : null) : current.emptySince;
    const state = { paused: false, resumedAt: now.toISOString(), ...(emptySince ? { emptySince } : {}), ...struck(current) };
    const value = state as Prisma.InputJsonValue;
    await tx.appSetting.upsert({ where: { key: STATE_KEY }, create: { key: STATE_KEY, value, updatedById: userId }, update: { value, updatedById: userId } });
    return { reason: null, at: null, ...state };
  });
}

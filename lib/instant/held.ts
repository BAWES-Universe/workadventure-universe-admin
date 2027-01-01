import type { Prisma } from '@prisma/client';
import { getAdapter } from '@/lib/app-adapter';
import type { ReadyMadeAdapter } from '@/lib/app-adapter/types';
import { prisma } from '@/lib/db';
import { checkPriceDrift } from '@/lib/instant/drift';
import { getInstantLimits } from '@/lib/instant/state';
import { INSTANT_PRICE_VERSION, instantCallFeeMicros, instantCatalog, type InstantLimits } from '@/lib/instant/values';

/**
 * An App action whose run cost more than its top price rests on its own, and everything else keeps working. It waits (a day, then a
 * week, then 30 days: Limits), the price list is read, and only with no rise there is it offered again. A run that then stays within
 * its price starts the count over; one that does not makes the next wait longer. A second action resting at the same time means the
 * price table itself cannot be trusted, and the caller rests every action.
 */

const KEY = 'instant-held-tools';

export interface HeldTool {
  chargedMicros: number;
  /** How many priced units that run could cost at most (pages of an Exa read; one for a search). */
  units: number;
  /** When the run that started this wait was settled. */
  at: string;
  /** How many tries in a row have cost too much: it sets the wait. */
  times: number;
  /** The wait was over and the price list showed no rise: it is offered again, not yet proven by a run. */
  checkedAt?: string;
  /** A price read that did not pass is not made again before this. */
  checkAfter?: string;
}

type Saved = Record<string, HeldTool>;
type Run = { toolSlug: string; sentAt?: Date | null; createdAt?: Date };

/** What a run of the tool is priced at now: each unit, and the call fee on top. Null for a tool no longer in the table. */
function priceOf(tool: string): { unit: number; fee: number } | null {
  const row = instantCatalog().find((one) => one.tool === tool);
  return row ? { unit: row.fromMicros - instantCallFeeMicros(), fee: instantCallFeeMicros() } : null;
}

/** Like with like: whether today's price for as many units covers what that run was charged. */
function covered(tool: string, held: HeldTool): boolean {
  const price = priceOf(tool);
  return !price || price.unit * held.units + price.fee >= held.chargedMicros;
}

type HeldWaits = Pick<InstantLimits, 'heldFirstMinutes' | 'heldSecondMinutes' | 'heldLaterMinutes'>;

export const heldWaitMinutes = (times: number, limits: HeldWaits): number => (times <= 1 ? limits.heldFirstMinutes : times === 2 ? limits.heldSecondMinutes : limits.heldLaterMinutes);

const isDue = (held: HeldTool, now: Date, limits: HeldWaits): boolean => now.getTime() >= Date.parse(held.at) + heldWaitMinutes(held.times, limits) * 60_000;

function parse(value: unknown): Saved {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, Partial<HeldTool>>)
      .filter(([, held]) => typeof held?.chargedMicros === 'number' && typeof held.units === 'number' && typeof held.at === 'string')
      .map(([tool, held]) => [tool, { ...held, times: typeof held.times === 'number' ? held.times : 1 }]),
  ) as Saved;
}

const lock = (tx: Prisma.TransactionClient) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('instant:state'))`;
const read = async (db: Pick<typeof prisma, 'appSetting'>): Promise<Saved> => parse((await db.appSetting.findUnique({ where: { key: KEY } }))?.value);
const write = async (tx: Prisma.TransactionClient, saved: Saved): Promise<void> => {
  const value = saved as unknown as Prisma.InputJsonValue;
  await tx.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value }, update: { value } });
};
const sentTime = (run: Run): number => (run.sentAt ?? run.createdAt ?? new Date(0)).getTime();

/**
 * Keeps what a run of this tool cost, and for how many units, inside the transaction that settles it. True when another action is
 * resting already, so every action is to rest. A run saved before units were kept has them worked out from its top price, which only
 * today's table can do.
 */
export async function holdInstantTool(tx: Prisma.TransactionClient, run: Run & { topMicros: bigint | number; priceVersion: string; units: number | null }, chargedMicros: number, at: Date = new Date()): Promise<boolean> {
  const price = priceOf(run.toolSlug);
  if (!price) return false;
  const units = run.units ?? (run.priceVersion === INSTANT_PRICE_VERSION ? Math.max(1, Math.round((Number(run.topMicros) - price.fee) / price.unit)) : null);
  if (units === null) return false;
  await lock(tx);
  const saved = await read(tx);
  // The wait begins when it is saved: `at` may be from when a long sweep began, and a run already on its way must never end it
  const from = new Date(Math.max(at.getTime(), Date.now()));
  // A hold our price has since caught up with is over: what comes now is the first again
  const before = saved[run.toolSlug] && !covered(run.toolSlug, saved[run.toolSlug]) ? saved[run.toolSlug] : null;
  const next: HeldTool = { chargedMicros, units, at: from.toISOString(), times: before ? before.times + 1 : 1 };
  if (covered(run.toolSlug, next)) return false;
  if (before && sentTime(run) <= Date.parse(before.at)) {
    // It went out before the wait began: the same fault, counted once. The dearer charge per unit is the one our price has to cover
    const perUnit = (held: HeldTool): number => (held.chargedMicros - price.fee) / held.units;
    if (perUnit(next) > perUnit(before)) saved[run.toolSlug] = { ...before, chargedMicros, units };
  } else {
    saved[run.toolSlug] = next;
  }
  await write(tx, saved);
  return Object.entries(saved).some(([tool, held]) => tool !== run.toolSlug && !held.checkedAt && !covered(tool, held));
}

/** A run with a measured charge within its price, sent after the wait began: the action has proved itself and the count starts over. */
export async function clearInstantHold(tx: Prisma.TransactionClient, run: Run): Promise<void> {
  if (!(await read(tx))[run.toolSlug]) return;
  await lock(tx);
  const saved = await read(tx);
  if (!saved[run.toolSlug] || sentTime(run) <= Date.parse(saved[run.toolSlug].at)) return;
  delete saved[run.toolSlug];
  await write(tx, saved);
}

/**
 * Its wait is over: read its price before offering it again. One caller reads at a time, and a read that does not pass is made again
 * a failure window later. A rise in the list rests every action (the price check does that itself).
 */
async function checkAgain(tool: string, now: Date, limits: InstantLimits, adapter: ReadyMadeAdapter | null): Promise<boolean> {
  if (!adapter?.instant) return false;
  const claimed = await prisma.$transaction(async (tx) => {
    await lock(tx);
    const saved = await read(tx);
    const held = saved[tool];
    // The rest found here may be a newer one than the caller saw: it has to be over itself
    if (!held || held.checkedAt || !isDue(held, now, limits) || (held.checkAfter && now.getTime() < Date.parse(held.checkAfter))) return null;
    saved[tool] = { ...held, checkAfter: new Date(now.getTime() + limits.pauseWindowMinutes * 60_000).toISOString() };
    await write(tx, saved);
    return held.at;
  });
  if (!claimed) return false;
  const report = await checkPriceDrift(adapter, undefined, tool);
  if (report.up.length > 0 || report.gone.length > 0 || report.unreachable.length > 0) return false;
  return prisma.$transaction(async (tx) => {
    await lock(tx);
    const saved = await read(tx);
    // Held again while the price was being read: that newer wait stands
    if (saved[tool]?.at !== claimed) return false;
    saved[tool] = { ...saved[tool], checkedAt: now.toISOString() };
    await write(tx, saved);
    return true;
  });
}

/** Whether the action is resting as saved now. No price is read, so it can be asked under a lock. */
export async function isInstantToolResting(db: Pick<typeof prisma, 'appSetting'>, tool: string): Promise<boolean> {
  const held = (await read(db))[tool];
  return !!held && !held.checkedAt && !covered(tool, held);
}

/** The tools resting now. A read that fails throws: a resting tool is never offered on a guess. */
export async function heldInstantTools(now: Date = new Date(), adapter: ReadyMadeAdapter | null = getAdapter()): Promise<Saved> {
  const resting = Object.entries(await read(prisma)).filter(([tool, held]) => !held.checkedAt && !covered(tool, held));
  if (resting.length === 0) return {};
  const limits = await getInstantLimits();
  const still: Saved = {};
  for (const [tool, held] of resting) {
    let offered = false;
    try {
      offered = isDue(held, now, limits) && (await checkAgain(tool, now, limits, adapter));
    } catch (error) {
      console.error('[Instant] Could not check a resting App:', error instanceof Error ? error.message : 'unknown');
    }
    if (!offered) still[tool] = held;
  }
  return still;
}

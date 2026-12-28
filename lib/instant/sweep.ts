import { prisma } from '@/lib/db';
import { getAdapter } from '@/lib/app-adapter';
import type { ReadyMadeAdapter } from '@/lib/app-adapter/types';
import { checkPriceDrift, type DriftReport } from '@/lib/instant/drift';
import { instantPauseNow } from '@/lib/instant/recover';
import { evaluatePause, lateRunsDueWhere, reconcileRun, sweepGoodwill, type GoodwillSweep } from '@/lib/instant/executor';
import { getInstantFunds, type InstantFunds } from '@/lib/instant/funds';
import { denyInstantOnSessions, type SessionSweep } from '@/lib/instant/sessions';
import { repairInstantReporting, type ReportingRepair } from '@/lib/instant/report';
import { settleCheckingReceipts } from '@/lib/task-receipts';
import { sweepPageOrders, type OrderSweep } from '@/lib/app-direct/pay';

/**
 * The bot server asks for this now and then (like the computer sweep). It looks unfinished runs up by their own id and settles what
 * can be settled (pending reconciliation), reads existing sessions back so none allows Instant, checks the trusted prices against
 * Composio's own listing (a price that moved up stops Instant), and runs the failure-rate pause check. Safe to run twice at once.
 */

const BATCH = 50;
const DRIFT_EVERY_MS = 6 * 60 * 60 * 1000;
let lastDriftAt = 0;

export interface SweepResult {
  looked: number;
  /** Receipts that left "checking" in this pass. */
  receipts: number;
  /** Goodwill give-backs the books never confirmed: tried again, or let go after the wait. */
  goodwill: GoodwillSweep;
  paused: boolean;
  /** The usage events mended in this pass (missing ones written, wrong amounts corrected) and the gaps still there, with the age of the oldest; null when the pass could not run. */
  reporting: ReportingRepair | null;
  sessions: SessionSweep;
  drift: DriftReport | null;
  /** Page payments nobody is watching, asked about at the payment service (see `sweepPageOrders`). */
  pageOrders: OrderSweep | null;
}

export async function sweepInstant(deps: { funds?: InstantFunds; adapter?: ReadyMadeAdapter | null; now?: Date; forceDrift?: boolean } = {}): Promise<SweepResult> {
  const funds = deps.funds ?? getInstantFunds();
  const adapter = deps.adapter === undefined ? getAdapter() : deps.adapter;
  const now = deps.now ?? new Date();
  // A stop whose wait is over is tried again here as well as on the next ask. First, so a fault this very pass finds is never lifted by it
  await instantPauseNow(now, adapter).catch((error) => console.error('[Instant] Could not try to come back:', error instanceof Error ? error.message : 'unknown'));
  const open = await prisma.instantRun.findMany({
    where: {
      OR: [
        { state: { in: ['reserving', 'held', 'sent', 'ambiguous'] } },
        { providerState: 'pending' },
        { state: { in: ['succeeded', 'failed', 'refused'] }, customerState: 'held' },
      ],
    },
    // The oldest attempt first (never tried first): runs that cannot be settled yet never keep the later ones from being tried
    orderBy: [{ checkedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
    take: BATCH,
    select: { id: true },
  });
  // Runs let go unconfirmed (released after Composio could not be asked, or after the wait with no log or no readable one) are looked for in Composio's log a little longer
  // (35 days, a few a sweep): what turns up corrects the vendor cost and what the receipt says, and never what the person pays. A run is asked again only when its spacing
  // has passed (15 minutes the first day, 2 hours to the seventh, 12 hours after), counted from its last look, so one whose log says nothing yet is not asked on every sweep
  const lateRuns = await prisma.instantRun.findMany({
    where: lateRunsDueWhere(now),
    orderBy: [{ checkedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
    take: 25,
    select: { id: true },
  });
  for (const row of [...open, ...lateRuns.filter((late) => !open.some((one) => one.id === late.id))]) {
    // Each run is judged by the time its own turn comes, not by when the sweep began: the ones before it may have taken long
    await reconcileRun(row.id, { funds, adapter, now: deps.now ?? new Date() }).catch((error) => console.error('[Instant] Could not look a run up:', error instanceof Error ? error.message : 'unknown'));
  }
  // A receipt still in checking whose runs have all ended is settled here too, so one the run's own pass could not move (a crash, a failed
  // write) never stays behind. Nothing here is asked of a person or a model.
  const receipts = await settleCheckingReceipts(BATCH, now).catch((error) => {
    console.error('[Instant] The receipt check failed:', error instanceof Error ? error.message : 'unknown');
    return 0;
  });
  const goodwill = await sweepGoodwill({ funds, adapter, now }).catch((error): GoodwillSweep => {
    console.error('[Instant] The give-back check failed:', error instanceof Error ? error.message : 'unknown');
    return { looked: 0, settled: 0, released: 0 };
  });
  // Usage events a settled run lacks (the write was refused) or has with other amounts than the run: mended from the run's own rows, a bounded batch a pass.
  // Nothing here asks an App, the credit books or a wallet for anything
  const reporting = await repairInstantReporting({ now }).catch((error): ReportingRepair | null => {
    console.error('[Instant] The usage event repair failed:', error instanceof Error ? error.message : 'unknown');
    return null;
  });
  const paused = await evaluatePause(now).catch(() => false);
  const sessions = await denyInstantOnSessions(BATCH, adapter).catch((error): SessionSweep => {
    console.error('[Instant] The session check failed:', error instanceof Error ? error.message : 'unknown');
    return { checked: 0, alreadyDenied: 0, denied: 0, gone: 0, failed: 0, remaining: 0 };
  });
  let drift: DriftReport | null = null;
  if (deps.forceDrift || Date.now() - lastDriftAt >= DRIFT_EVERY_MS) {
    drift = await checkPriceDrift(adapter).catch((error) => {
      console.error('[Instant] The price check failed:', error instanceof Error ? error.message : 'unknown');
      return null;
    });
    // The clock starts only when the check finished and Composio answered for every tool (and any pause it needed was made): a failed or partial check is tried again by the next sweep
    if (drift && drift.unreachable.length === 0) lastDriftAt = Date.now();
  }
  // Orders of paid pages that nobody is watching any more are asked about here too, so the same call that settles what is owed settles what
  // was paid. A failure of this never stops the rest of the sweep.
  const pageOrders = await sweepPageOrders(now).catch((error): OrderSweep | null => {
    console.error('[Instant] The page order check failed:', error instanceof Error ? error.message : 'unknown');
    return null;
  });
  return { looked: open.length, receipts, goodwill, paused, reporting, sessions, drift, pageOrders };
}

/** For tests. */
export function forgetDriftClock(): void {
  lastDriftAt = 0;
}

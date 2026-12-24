import * as Sentry from '@sentry/nextjs';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { refundHold } from '@/lib/credit-spend';
import { retryWaitMs } from '@/lib/computer-retry';
import { ALERT_TRANSACTION_OPTIONS, tellSentry } from '@/lib/computer-alerts';
import { HOLD_IN_LAST_STRETCH } from '@/lib/computer-stretch';
import { reportFailure } from '@/lib/report-failure';

/**
 * The refund of what a failed computer job drew from credit is an OBLIGATION until the funding books acknowledge it (table computer_refund_obligations).
 *
 * It is written once per hold BEFORE the refund is asked, with the amount fixed at that moment and the refund key of the hold (`giveback:<holdKey>`), so every
 * retry asks the books for exactly the same refund and gets the same answer back, and a refund the books made but that was never heard about is found again by
 * its key. A failed try is kept (attempts, last try, last error) and tried again with a growing wait (one minute to an hour); one that stays unacknowledged
 * past an hour is told to Sentry once and shows as overdue in the operations view, with what support needs: the original job, the person, the amount owed,
 * the last try and why it failed. The row keeps the minimum references to finish the reimbursement without the job, so a Brick's deletion is never held
 * for ever by a refund that cannot be made, and the refund is still made, or still seen, afterwards.
 */

/** How long an obligation may stay unacknowledged before it is told to Sentry and shows as overdue. */
export const REFUND_OVERDUE_MS = 60 * 60 * 1000;

export const refundKeyOf = (holdKey: string): string => `giveback:${holdKey}`;

/**
 * Writes what is owed for a job's settled credit holds that have not gone back in full: once per hold, the amount as it is now. Safe to say twice (a hold that
 * has an obligation keeps its own). Returns how many were new.
 */
export async function recordRefundObligations(jobId: string): Promise<number> {
  // Only what the job's LAST stretch drew: a job that was paused and carried on keeps what its earlier stretches drew (a pause is never given back: lib/computer-stretch)
  const holds = await prisma.$queryRaw<Array<{ holdKey: string; personId: string; customerMicros: bigint | null; refundedMicros: bigint }>>(Prisma.sql`
    SELECT h."hold_key" AS "holdKey", h."person_id" AS "personId", h."customer_micros" AS "customerMicros", h."refunded_micros" AS "refundedMicros"
    FROM "credit_holds" h JOIN "computer_jobs" j ON j."id" = h."job_key"
    WHERE h."job_key" = ${jobId} AND h."category" = 'computers' AND h."state" = 'settled' AND ${HOLD_IN_LAST_STRETCH}`);
  const data = holds
    .map((hold) => ({ hold, left: Number(hold.customerMicros ?? 0) - Number(hold.refundedMicros) }))
    .filter(({ left }) => left > 0)
    .map(({ hold, left }) => ({ jobId, personId: hold.personId, holdKey: hold.holdKey, refundKey: refundKeyOf(hold.holdKey), amountMicros: BigInt(left) }));
  if (data.length === 0) return 0;
  const created = await prisma.computerRefundObligation.createMany({ data, skipDuplicates: true });
  return created.count;
}

/**
 * The obligations of a Brick's failed jobs that have none yet, so a purge may go on without the jobs (the obligations carry what is needed). EVERY job that qualifies,
 * a page at a time in the order of their ids: a Brick with more of them than one page is never left blocked on the ones a first page never reached.
 */
export async function recordRefundObligationsForBrick(botId: string, page = 500): Promise<void> {
  let after: string | undefined;
  for (;;) {
    const jobs = await prisma.computerJob.findMany({
      where: { botId, status: { in: ['failed', 'stopped'] }, endedBy: { in: ['error', 'pool'] } },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: page,
      ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    });
    for (const job of jobs) await recordRefundObligations(job.id);
    if (jobs.length < page) return;
    after = jobs[jobs.length - 1].id;
  }
}

export type AttemptResult = 'acknowledged' | 'owed' | 'none';

/**
 * Asks the books for one obligation's refund, with its own amount and key. Only when it is due (or `force`). An answer of the books, replayed or new, is the
 * acknowledgement (it keeps what they gave back); anything else is kept as the last error and tried again later. Never throws.
 */
export async function attemptRefundObligation(holdKey: string, now: Date = new Date(), options: { force?: boolean } = {}): Promise<AttemptResult> {
  try {
    const one = await prisma.computerRefundObligation.findUnique({ where: { holdKey } });
    if (!one) return 'none';
    if (one.state === 'acknowledged') return 'none';
    if (!options.force && one.nextAttemptAt && one.nextAttemptAt.getTime() > now.getTime()) return 'owed';
    let error: string | null = null;
    let given = 0;
    try {
      const result = await refundHold({ holdKey: one.holdKey, refundKey: one.refundKey, amountMicros: Number(one.amountMicros), reason: 'platform_failure' }, now);
      if (result.ok) given = result.refundedMicros;
      else error = result.reason;
    } catch (thrown) {
      error = (thrown instanceof Error ? thrown.message : 'unknown').slice(0, 190);
    }
    if (error === null) {
      await prisma.computerRefundObligation.updateMany({
        where: { id: one.id, state: 'owed' },
        data: { state: 'acknowledged', acknowledgedAt: now, acknowledgedMicros: BigInt(given), attempts: { increment: 1 }, lastAttemptAt: now, lastError: null, nextAttemptAt: null },
      });
      return 'acknowledged';
    }
    // The wait is worked out from the count that THIS write advances: the row is locked while it is read and written, so two tries that fail together (the sweep and a
    // support retry) record two attempts one after the other and the second waits the longer time, never the same one from the same old count
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "computer_refund_obligations" WHERE "id" = ${one.id} FOR UPDATE`);
      const current = await tx.computerRefundObligation.findUnique({ where: { id: one.id }, select: { attempts: true, state: true, lastAttemptAt: true } });
      if (!current || current.state !== 'owed') return;
      // A try that read an earlier clock than the one already kept (two tries failing together, a support retry racing the sweep) never moves the last try or the
      // deadline backwards: both start from the later of the two
      const base = current.lastAttemptAt && current.lastAttemptAt.getTime() > now.getTime() ? current.lastAttemptAt : now;
      await tx.computerRefundObligation.update({
        where: { id: one.id },
        data: { attempts: current.attempts + 1, lastAttemptAt: base, lastError: error, nextAttemptAt: new Date(base.getTime() + retryWaitMs(current.attempts + 1)) },
      });
    });
    return 'owed';
  } catch (caught) {
    console.error('[Computer] Could not keep a refund obligation:', caught instanceof Error ? caught.message : 'unknown');
    reportFailure('lib/computer-refunds', '[Computer] Could not keep a refund obligation', caught);
    return 'owed';
  }
}

/** The refunds owed for one job: written if they were not, and every one that is due is asked for. Never throws. */
export async function settleRefundObligations(jobId: string, now: Date = new Date()): Promise<void> {
  try {
    await recordRefundObligations(jobId);
    const owed = await prisma.computerRefundObligation.findMany({ where: { jobId, state: 'owed' }, select: { holdKey: true } });
    for (const one of owed) await attemptRefundObligation(one.holdKey, now);
  } catch (error) {
    console.error('[Computer] Could not give back the credit a job drew:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/computer-refunds', '[Computer] Could not give back the credit a job drew', error);
  }
}

/**
 * The sweep's part: asks again for every obligation that is due, and tells Sentry once about each that has gone unacknowledged for longer than an hour. Never
 * throws.
 */
export async function sweepRefundObligations(now: Date = new Date(), batch = 50): Promise<{ looked: number; acknowledged: number; alerted: number }> {
  const result = { looked: 0, acknowledged: 0, alerted: 0 };
  try {
    const due = await prisma.computerRefundObligation.findMany({ where: { state: 'owed', OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] }, orderBy: { createdAt: 'asc' }, take: batch, select: { holdKey: true } });
    for (const one of due) {
      result.looked++;
      if ((await attemptRefundObligation(one.holdKey, now)) === 'acknowledged') result.acknowledged++;
    }
    const old = await prisma.computerRefundObligation.findMany({ where: { state: 'owed', alertedAt: null, createdAt: { lte: new Date(now.getTime() - REFUND_OVERDUE_MS) } }, take: 20 });
    for (const one of old) {
      // One obligation's trouble never ends the loop for the rest. The row is locked (FOR UPDATE SKIP LOCKED) in a transaction, Sentry is told INSIDE it, and `alertedAt` is
      // set before the commit: two sweeps never both get the row (the other skips it), and a worker that dies or a capture that throws rolls back, so `alertedAt` stays empty
      // and the next sweep tells it. The worst case before the flush (a capture followed by a commit that fails) is a second alert. The mark means handed to Sentry and flushed, not accepted by it (lib/computer-alerts)
      try {
        const told = await prisma.$transaction(async (tx) => {
          // What the alert says is read from the row AS LOCKED: a try that failed between the candidate read and the lock (a support retry) is in it, never the older figures
          const locked = await tx.$queryRaw<Array<{ id: string; job_id: string; hold_key: string; amount_micros: bigint; attempts: number; last_error: string | null; created_at: Date }>>(
            Prisma.sql`SELECT "id", "job_id", "hold_key", "amount_micros", "attempts", "last_error", "created_at" FROM "computer_refund_obligations" WHERE "id" = ${one.id} AND "state" = 'owed' AND "alerted_at" IS NULL FOR UPDATE SKIP LOCKED`,
          );
          if (locked.length !== 1) return false;
          const row = locked[0];
          // Told, then flushed, inside the transaction (lib/computer-alerts): a flush that does not confirm rolls the claim back and the next sweep tells it again
          await tellSentry(() =>
            Sentry.captureMessage('A refund of credit a failed computer job drew has not been acknowledged by the books for over an hour', {
              level: 'error',
              tags: { area: 'computer', step: 'refund_obligation_age' },
              extra: { jobId: row.job_id, holdKey: row.hold_key, amountMicros: Number(row.amount_micros), attempts: row.attempts, lastError: row.last_error, since: row.created_at.toISOString() },
            }),
          );
          await tx.computerRefundObligation.update({ where: { id: one.id }, data: { alertedAt: now } });
          return true;
        }, ALERT_TRANSACTION_OPTIONS);
        if (told) result.alerted++;
      } catch (error) {
        console.error('[Computer] Could not tell Sentry about an overdue refund (the next sweep tells it):', error instanceof Error ? error.message : 'unknown');
        reportFailure('lib/computer-refunds', '[Computer] Could not tell Sentry about an overdue refund (the next sweep tells …', error);
      }
    }
  } catch (error) {
    console.error('[Computer] The refund sweep failed:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/computer-refunds', '[Computer] The refund sweep failed', error);
  }
  return result;
}

/** What became of the credit a failed computer job drew: what the books acknowledged giving back, and what is still owed to the person. */
export interface RefundState {
  returnedMicros: number;
  pendingMicros: number;
}

/**
 * Per job (of the ones that failed on our side), what the funding books gave back and what they still owe: the settled credit holds of the job
 * (what came back is a hold's own `refunded_micros`) and the refund obligations, which are the durable record of what is owed. An obligation not acknowledged is owed
 * (its amount, fixed when it was written); a hold with no obligation yet is owed what it still has; an obligation whose hold is gone (the Brick was purged) is still
 * owed. A job with nothing drawn from credit has no entry. Reads only; this is what a receipt and a report read BEFORE they say a refund is made.
 */
export async function refundStatesFor(jobIds: readonly string[], within?: Prisma.TransactionClient): Promise<Map<string, RefundState>> {
  const out = new Map<string, RefundState>();
  if (jobIds.length === 0) return out;
  // One snapshot for both reads: a refund acknowledged between them would otherwise show a hold that has not been refunded next to an obligation that is no longer owed (neither returned nor pending).
  // The holds read are the SAME ones the obligations are written for (the job's last stretch, `HOLD_IN_LAST_STRETCH`): a job that was paused and carried on keeps what its earlier stretches drew
  // (lib/computer-stretch), so those holds are neither returned nor pending here. A job that was never paused has all its holds in its last stretch.
  // A caller that reads other books beside these (a report: the give-back decision and the time event) passes its own snapshot as `within`, so all of it is one moment.
  const readHolds = (db: Pick<Prisma.TransactionClient, '$queryRaw'>) => db.$queryRaw<Array<{ jobKey: string; holdKey: string; customerMicros: bigint | null; refundedMicros: bigint }>>(Prisma.sql`
        SELECT h."job_key" AS "jobKey", h."hold_key" AS "holdKey", h."customer_micros" AS "customerMicros", h."refunded_micros" AS "refundedMicros"
        FROM "credit_holds" h JOIN "computer_jobs" j ON j."id" = h."job_key"
        WHERE h."job_key" IN (${Prisma.join([...jobIds])}) AND h."category" = 'computers' AND h."state" = 'settled' AND ${HOLD_IN_LAST_STRETCH}`);
  const readObligations = (db: Pick<Prisma.TransactionClient, 'computerRefundObligation'>) =>
    db.computerRefundObligation.findMany({ where: { jobId: { in: [...jobIds] } }, select: { jobId: true, holdKey: true, amountMicros: true, state: true } });
  const [holds, obligations] = within
    ? [await readHolds(within), await readObligations(within)]
    : await prisma.$transaction([readHolds(prisma), readObligations(prisma)], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  const entry = (id: string): RefundState => {
    let found = out.get(id);
    if (!found) {
      found = { returnedMicros: 0, pendingMicros: 0 };
      out.set(id, found);
    }
    return found;
  };
  const obligated = new Map(obligations.map((one) => [one.holdKey, one] as const));
  for (const hold of holds) {
    const state = entry(hold.jobKey);
    state.returnedMicros += Number(hold.refundedMicros);
    const ob = obligated.get(hold.holdKey);
    state.pendingMicros += ob ? (ob.state === 'owed' ? Number(ob.amountMicros) : 0) : Math.max(0, Number(hold.customerMicros ?? 0) - Number(hold.refundedMicros));
  }
  // An obligation with no hold read above: its hold is gone (the Brick was purged) or it is of an earlier stretch (an older build wrote it before the stretch rule). Either way it is a real
  // debt the books were told to make good, so it is said whole: still owed while it is `owed`, and counted as returned once the books acknowledge it, so the person is never shown less than
  // came back (GPT round 6, finding 10: the stretch rule filters the hold-only branch, never an obligation that was written).
  const seen = new Set(holds.map((hold) => hold.holdKey));
  for (const one of obligations) {
    if (seen.has(one.holdKey)) continue;
    if (one.state === 'owed') entry(one.jobId).pendingMicros += Number(one.amountMicros);
    else entry(one.jobId).returnedMicros += Number(one.amountMicros);
  }
  return out;
}

export interface RefundObligationRow {
  jobId: string;
  personId: string;
  holdKey: string;
  amountMicros: number;
  attempts: number;
  lastAttemptAt: string | null;
  lastError: string | null;
  nextAttemptAt: string | null;
  ageMinutes: number;
  overdue: boolean;
}

export interface RefundOverview {
  owed: { count: number; amountMicros: number; oldestAt: string | null; oldestMinutes: number | null; overdue: number };
  /** Support's list: the oldest first, up to 100. */
  rows: RefundObligationRow[];
}

/** What is owed and not yet acknowledged, for operations and support. Reads only. */
export async function refundOverview(now: Date = new Date()): Promise<RefundOverview> {
  // The rows, the totals and the overdue count are read in ONE snapshot: a refund acknowledged between three separate reads would be listed as overdue and counted as none owed
  const { owed, totals, overdueCount } = await prisma.$transaction(
    async (tx) => ({
      owed: await tx.computerRefundObligation.findMany({ where: { state: 'owed' }, orderBy: { createdAt: 'asc' }, take: 100 }),
      totals: await tx.computerRefundObligation.aggregate({ where: { state: 'owed' }, _count: { _all: true }, _sum: { amountMicros: true }, _min: { createdAt: true } }),
      overdueCount: await tx.computerRefundObligation.count({ where: { state: 'owed', createdAt: { lte: new Date(now.getTime() - REFUND_OVERDUE_MS) } } }),
    }),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  const oldest = totals._min.createdAt;
  return {
    owed: {
      count: totals._count._all,
      amountMicros: Number(totals._sum.amountMicros ?? 0),
      oldestAt: oldest?.toISOString() ?? null,
      oldestMinutes: oldest ? Math.floor((now.getTime() - oldest.getTime()) / 60_000) : null,
      overdue: overdueCount,
    },
    rows: owed.map((one) => ({
      jobId: one.jobId,
      personId: one.personId,
      holdKey: one.holdKey,
      amountMicros: Number(one.amountMicros),
      attempts: one.attempts,
      lastAttemptAt: one.lastAttemptAt?.toISOString() ?? null,
      lastError: one.lastError,
      nextAttemptAt: one.nextAttemptAt?.toISOString() ?? null,
      ageMinutes: Math.floor((now.getTime() - one.createdAt.getTime()) / 60_000),
      overdue: now.getTime() - one.createdAt.getTime() >= REFUND_OVERDUE_MS,
    })),
  };
}

/** Support asks again now (not waiting for the next try): the books answer with the same refund, never a second one. */
export async function retryRefundObligation(holdKey: string, now: Date = new Date()): Promise<{ found: boolean; result: AttemptResult }> {
  const one = await prisma.computerRefundObligation.findUnique({ where: { holdKey }, select: { id: true } });
  if (!one) return { found: false, result: 'none' };
  return { found: true, result: await attemptRefundObligation(holdKey, now, { force: true }) };
}

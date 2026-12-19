import { Prisma } from '@prisma/client';
import * as Sentry from '@sentry/nextjs';
import { ALERT_TRANSACTION_OPTIONS, tellSentry } from '@/lib/computer-alerts';
import { prisma } from '@/lib/db';
import { APP_RECEIPT_SHARED_NOTE, APP_RECEIPT_SHARED_TITLE, OUTCOME_WORDS } from '@/lib/task-receipt-words';
import { paidBy } from '@/lib/paid-by';
import type { ActivityItem } from '@/lib/task-receipts';
import type { ActivityOutcome } from '@/lib/task-receipts-values';

type Tx = Prisma.TransactionClient;

/** How far back the admin count looks. */
export const COLLISION_COUNT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A provider receipt id should name one call. An observation that finds it already used by another call is kept as its own row, never as an edit of an
 * existing one (D12). The earlier calls whose release rested on that receipt alone are the ones that go back on hold: they are named here, so the person
 * is shown a line and the status never changes without one (D3, D6, D13). A receipt that was already shared changes nothing for anyone, so it names none.
 * Called inside the transaction that stores the observation: both commit together or neither does.
 */
export async function recordReceiptCollision(tx: Tx, line: { eventId: string; provider: string }, others: readonly string[]): Promise<void> {
  if (others.length === 0) return;
  const released = others.length === 1 ? await tx.appUseResolution.findMany({ where: { eventId: { in: [...others] }, evidence: 'receipt' }, select: { eventId: true } }) : [];
  await tx.appUseCollision.createMany({
    data: [{ eventId: line.eventId, provider: line.provider, otherEventIds: [...others], heldAgainEventIds: released.map((row) => row.eventId) }],
    skipDuplicates: true,
  });
}

/**
 * Tells admins about each collision once. The row is locked (FOR UPDATE SKIP LOCKED) in a transaction, Sentry is told inside it and flushed, and `alerted_at` is set
 * before the commit (the shape of lib/computer-alerts): a capture that fails rolls back and the next sweep tells it again. Neither the receipt nor the provider's reply is sent.
 */
export async function alertReceiptCollisions(now: Date = new Date(), batch = 20): Promise<number> {
  const waiting = await prisma.appUseCollision.findMany({ where: { alertedAt: null }, orderBy: { recordedAt: 'asc' }, take: batch });
  let told = 0;
  for (const one of waiting) {
    try {
      const done = await prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<Array<{ event_id: string }>>(Prisma.sql`SELECT "event_id" FROM "app_use_collisions" WHERE "event_id" = ${one.eventId} AND "alerted_at" IS NULL FOR UPDATE SKIP LOCKED`);
        if (locked.length !== 1) return false;
        await tellSentry(() =>
          Sentry.captureMessage('A provider receipt matched two App calls: nothing is settled from it until a person-confirmed report or the provider log says which', {
            level: 'error',
            tags: { area: 'apps', step: 'receipt_collision', provider: one.provider },
            extra: { eventId: one.eventId, otherEventIds: one.otherEventIds, heldAgain: one.heldAgainEventIds.length, at: one.recordedAt.toISOString() },
          }),
        );
        await tx.appUseCollision.update({ where: { eventId: one.eventId }, data: { alertedAt: now } });
        return true;
      }, ALERT_TRANSACTION_OPTIONS);
      if (done) told++;
    } catch (error) {
      console.error('[Apps] Could not tell Sentry about a shared receipt (the next sweep tells it):', error instanceof Error ? error.message : 'unknown');
    }
  }
  return told;
}

/** What the admin screen shows: how many receipts matched two calls, in the last days and in all. Reads only. */
export async function receiptCollisionCount(now: Date = new Date()): Promise<{ days: number; recent: number; total: number }> {
  const since = new Date(now.getTime() - COLLISION_COUNT_DAYS * DAY_MS);
  const [recent, total] = await Promise.all([prisma.appUseCollision.count({ where: { recordedAt: { gte: since } } }), prisma.appUseCollision.count()]);
  return { days: COLLISION_COUNT_DAYS, recent, total };
}

/** The id one of these lines has in a person's Activity list. */
export const collisionActivityIdOf = (eventId: string): string => `act_check_${eventId}`;

/**
 * The lines a person is shown when a release of theirs went back on hold because its provider receipt matched a second call: dated, never charged, never
 * edited. Nothing is taken from the person for the time it takes (Universe pays it), so these lines carry no amount.
 */
export async function givenBackAgainActivity(personId: string, limit: number): Promise<ActivityItem[]> {
  const rows = await prisma.$queryRaw<Array<{ event_id: string; at: Date }>>(Prisma.sql`
    SELECT h.event_id, c.recorded_at AS at
    FROM app_use_collisions c
    CROSS JOIN LATERAL unnest(c.held_again_event_ids) AS h(event_id)
    JOIN meter_events e ON e.event_id = h.event_id
    WHERE e.person_id = ${personId} AND e.kind = 'app_use'
    ORDER BY c.recorded_at DESC, h.event_id DESC
    LIMIT ${limit}`);
  const who = paidBy({ kind: 'platform' }, personId);
  const outcome: ActivityOutcome = 'unconfirmed';
  return rows.map((row) => ({
    id: collisionActivityIdOf(row.event_id),
    title: APP_RECEIPT_SHARED_TITLE,
    at: row.at.toISOString(),
    state: 'done' as const,
    outcome,
    outcomeText: OUTCOME_WORDS[outcome],
    outcomeNote: APP_RECEIPT_SHARED_NOTE,
    actions: [],
    spentMicros: null,
    category: 'apps' as const,
    payer: who.payer,
    payerName: who.payerName,
    paidBy: who.label,
    lines: [],
  }));
}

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
  const written = await tx.appUseCollision.createMany({
    // The time is set here, as an instant (Prisma writes it as UTC), so the day grouping of the alerts never depends on the database's time zone
    data: [{ eventId: line.eventId, provider: line.provider, otherEventIds: [...others], heldAgainEventIds: released.map((row) => row.eventId), recordedAt: new Date() }],
    skipDuplicates: true,
  });
  if (!written.count) return;
  // Every collision is its own error line, whatever the alert says: the provider, the day and how many there have been that day. Never the receipt, a person or a reply
  const day = new Date().toISOString().slice(0, 10);
  const count = await tx.appUseCollision.count({ where: { recordedAt: { gte: new Date(`${day}T00:00:00.000Z`) } } });
  console.error(`[Apps] A provider receipt matched two calls. provider=${line.provider} day=${day} count=${count}`);
}

const dayStart = (day: string) => new Date(`${day}T00:00:00.000Z`);

/**
 * Every collision is recorded and counted, but admins are alerted once at the first collision of a UTC day, and the rest of that day comes as one daily summary
 * once the day is over (not one alert each: a provider fault can repeat many times). Each day is handled under its own advisory lock, so two sweeps never both
 * tell the first one. Sentry is told inside the transaction and flushed, and `alerted_at` is set before the commit (the shape of lib/computer-alerts): a capture
 * that fails rolls back and the next sweep tells it again. Neither the receipt nor the provider's reply is sent. Returns how many alerts were handed over.
 */
export async function alertReceiptCollisions(now: Date = new Date(), days = 10): Promise<number> {
  const waiting = await prisma.$queryRaw<Array<{ day: string }>>(Prisma.sql`
    SELECT to_char("recorded_at", 'YYYY-MM-DD') AS day FROM "app_use_collisions" WHERE "alerted_at" IS NULL GROUP BY 1 ORDER BY 1 LIMIT ${days}`);
  let told = 0;
  for (const { day } of waiting) {
    const from = dayStart(day);
    const to = new Date(from.getTime() + DAY_MS);
    try {
      told += await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`app-collisions:${day}`}, 0))`;
        const range = { recordedAt: { gte: from, lt: to } };
        const open = await tx.appUseCollision.findMany({ where: { ...range, alertedAt: null }, orderBy: [{ recordedAt: 'asc' }, { eventId: 'asc' }] });
        if (open.length === 0) return 0;
        if ((await tx.appUseCollision.count({ where: { ...range, alertedAt: { not: null } } })) === 0) {
          const first = open[0];
          await tellSentry(() =>
            Sentry.captureMessage('A provider receipt matched two App calls: nothing is settled from it until a person-confirmed report or the provider log says which', {
              level: 'error',
              tags: { area: 'apps', step: 'receipt_collision', provider: first.provider },
              extra: { day, eventId: first.eventId, otherEventIds: first.otherEventIds, heldAgain: first.heldAgainEventIds.length, at: first.recordedAt.toISOString() },
            }),
          );
          await tx.appUseCollision.update({ where: { eventId: first.eventId }, data: { alertedAt: now } });
          return 1;
        }
        // The first of the day was told: the rest wait for the summary, sent once the day is over
        if (to > now) return 0;
        await tellSentry(() =>
          Sentry.captureMessage(`More provider receipts matched two App calls on ${day}: ${open.length}`, {
            level: 'warning',
            tags: { area: 'apps', step: 'receipt_collision_summary' },
            extra: { day, count: open.length, heldAgain: open.reduce((sum, row) => sum + row.heldAgainEventIds.length, 0), providers: [...new Set(open.map((row) => row.provider))] },
          }),
        );
        await tx.appUseCollision.updateMany({ where: { eventId: { in: open.map((row) => row.eventId) }, alertedAt: null }, data: { alertedAt: now } });
        return 1;
      }, ALERT_TRANSACTION_OPTIONS);
    } catch (error) {
      console.error('[Apps] Could not tell Sentry about shared receipts (the next sweep tells it):', error instanceof Error ? error.message : 'unknown');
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

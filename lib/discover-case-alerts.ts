import * as Sentry from '@sentry/nextjs';
import { Prisma } from '@prisma/client';
import { ALERT_TRANSACTION_OPTIONS, tellSentry } from '@/lib/computer-alerts';
import { prisma } from '@/lib/db';
import { sweepLimits, DISCOVER_SWEEP_MS } from '@/lib/discover-sweep';

// PagerDuty's default escalation timeout for an unacknowledged incident.
// https://docs.pagerduty.com/incident-management/schedules/escalation-policies
export const ESCALATION_MS = 30 * 60_000;

function alertAdmin(number: number) {
  const message = 'Discover case #' + number;
  console.warn(message);
  Sentry.withScope((scope) => {
    // The first alert can run inside the report request. Even automatic breadcrumbs, request fields,
    // actor information and contexts from the SDK must not ride along.
    scope.clear();
    scope.addEventProcessor(({ event_id, timestamp, environment, release }) => ({
      event_id, timestamp, environment, release, message, level: 'warning',
    }));
    Sentry.captureMessage(message, 'warning');
  });
}

/**
 * Deliver a newly opened case or sweep overdue ones. Only the case number is even SELECTed.
 * The claim lasts through the flush, so two Orbit processes cannot send the same reminder together.
 * If the handoff fails, the transaction rolls back and the next sweep can pick it up.
 */
export async function alertCases(now = new Date(), only?: number): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ number: number }>>(Prisma.sql`
      SELECT "number" FROM "discover_cases"
      WHERE "closed_at" IS NULL AND "acknowledged_at" IS NULL AND "next_alert_at" <= ${now}
        ${only === undefined ? Prisma.empty : Prisma.sql`AND "number" = ${only}`}
      ORDER BY "next_alert_at", "number" LIMIT ${sweepLimits.batch}
      FOR UPDATE SKIP LOCKED`);
    if (!rows.length) return 0;
    await tellSentry(() => rows.forEach(({ number }) => alertAdmin(number)));
    await tx.discoverCase.updateMany({
      where: { number: { in: rows.map((row) => row.number) } },
      data: { nextAlertAt: new Date(now.getTime() + ESCALATION_MS) },
    });
    return rows.length;
  }, ALERT_TRANSACTION_OPTIONS);
}

const KEY = Symbol.for('universe.discover.case-alerts');
const timers = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

export function startDiscoverCaseAlerts(run: () => Promise<number> = alertCases) {
  if (timers[KEY]) return;
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await run();
    } catch {
      // Cases stay due. A driver or SDK error could contain private data.
      console.error('[Discover] Could not send case alerts.');
    } finally {
      running = false;
    }
  }, DISCOVER_SWEEP_MS);
  timer.unref?.();
  timers[KEY] = timer;
}

export function stopDiscoverCaseAlerts() {
  clearInterval(timers[KEY]);
  delete timers[KEY];
}

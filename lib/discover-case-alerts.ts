import * as Sentry from '@sentry/nextjs';
import { Prisma } from '@prisma/client';
import { ALERT_TRANSACTION_OPTIONS, tellSentry } from '@/lib/computer-alerts';
import { prisma } from '@/lib/db';
import { sweepLimits, DISCOVER_SWEEP_MS } from '@/lib/discover-sweep';
import { reportFailure } from '@/lib/report-failure';

// PagerDuty's default escalation timeout for an unacknowledged incident.
// https://docs.pagerduty.com/incident-management/schedules/escalation-policies
export const ESCALATION_MS = 30 * 60_000;

// With no Sentry client, or one that was initialised without a DSN (it has no transport: capture and flush both "succeed" and nothing leaves
// the server), nothing can be delivered. The alert is NOT recorded as sent then: the cases stay due and are sent the moment a
// transport exists. The log line that says so is written once per escalation interval, not on every sweep.
function canDeliver(): boolean {
  const client = Sentry.getClient?.();
  return Boolean(client && (client.getDsn?.() || client.getTransport?.()));
}
let silencedUntil = 0;
function noTransport(waiting: number, now: Date) {
  if (now.getTime() < silencedUntil) return;
  silencedUntil = now.getTime() + ESCALATION_MS;
  console.error('[Discover] ' + waiting + ' case(s) are waiting for a page and no alert transport (Sentry) is configured. They stay due until one is.');
}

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
 * A listing sends ONE alert in an escalation interval, whatever number of cases it has open: its alerts are claimed under a lock of the
 * listing, the oldest due case sends, and the others (still due) wait until no case of the listing has alerted within the interval.
 * The claim lasts through the flush, so two Orbit processes cannot send for the same listing together.
 * If the handoff fails, the transaction rolls back and the next sweep can pick it up.
 * The interval runs on the sweep's clock (`now`, what the caller passes), not on the moment the alert is captured: waiting for a connection
 * or for the listing's lock inside the transaction is bounded (about 15 seconds with ALERT_TRANSACTION_OPTIONS), so two alerts of one
 * listing can be that much less than ESCALATION_MS apart, never sent together. Mixing the clocks of several processes would be worse.
 */
export async function alertCases(now = new Date(), only?: number): Promise<number> {
  return prisma.$transaction(async (tx) => {
    // The listings that can send NOW, oldest due first: one that has a case alerted within the interval is left out here, before the limit,
    // so listings that cannot send never fill the batch and keep later ones waiting. (Asked again under each listing's lock below.)
    const due = await tx.$queryRaw<Array<{ listingId: string }>>(Prisma.sql`
      SELECT c."listing_id" AS "listingId" FROM "discover_cases" c
      WHERE c."closed_at" IS NULL AND c."acknowledged_at" IS NULL AND c."next_alert_at" <= ${now}
        ${only === undefined ? Prisma.empty : Prisma.sql`AND c."number" = ${only}`}
        AND NOT EXISTS (
          SELECT 1 FROM "discover_cases" s
          WHERE s."listing_id" = c."listing_id" AND s."number" <> c."number" AND s."closed_at" IS NULL AND s."acknowledged_at" IS NULL
            AND s."alerted_at" > ${new Date(now.getTime() - ESCALATION_MS)})
      GROUP BY c."listing_id" ORDER BY min(c."next_alert_at"), c."listing_id" LIMIT ${sweepLimits.batch}`);
    const send: number[] = [];
    for (const { listingId } of [...due].sort((a, b) => (a.listingId < b.listingId ? -1 : 1))) {
      // Taken in one order (listing ids sorted, whatever order they were found in), so two sweeps cannot wait for each other
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'discover-alert-on:' + listingId}))`;
      // Looked at again under the lock: the case is still due and open, and no other case of this listing alerted within the interval
      const [pick] = await tx.$queryRaw<Array<{ number: number }>>(Prisma.sql`
        SELECT c."number" FROM "discover_cases" c
        WHERE c."listing_id" = ${listingId} AND c."closed_at" IS NULL AND c."acknowledged_at" IS NULL AND c."next_alert_at" <= ${now}
          ${only === undefined ? Prisma.empty : Prisma.sql`AND c."number" = ${only}`}
          AND NOT EXISTS (
            SELECT 1 FROM "discover_cases" s
            WHERE s."listing_id" = c."listing_id" AND s."number" <> c."number" AND s."closed_at" IS NULL AND s."acknowledged_at" IS NULL
              AND s."alerted_at" > ${new Date(now.getTime() - ESCALATION_MS)})
        ORDER BY c."next_alert_at", c."number" LIMIT 1
        FOR UPDATE OF c SKIP LOCKED`);
      if (pick) send.push(pick.number);
    }
    if (!send.length) return 0;
    if (!canDeliver()) {
      noTransport(send.length, now);
      return 0;
    }
    await tellSentry(() => send.forEach(alertAdmin));
    await tx.discoverCase.updateMany({
      where: { number: { in: send } },
      data: { alertedAt: now, nextAlertAt: new Date(now.getTime() + ESCALATION_MS) },
    });
    return send.length;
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
      reportFailure('lib/discover-case-alerts', '[Discover] Could not send case alerts');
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

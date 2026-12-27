import { prisma } from '@/lib/db';
import { overview as grantsOverview } from '@/lib/grants-admin';
import { getServerLimitsOrThrow } from '@/lib/bot-limits';
import { getMeterSettingsStrict } from '@/lib/meter';
import { envelopeIn } from '@/lib/meter-allowance';
import { monthOf } from '@/lib/meter-values';
import { getCodeJobLimitsStrict } from '@/lib/workbench/state';
import type { LimitsOverview, MostUsed, RanOut } from '@/lib/limits-overview-view';

/** What the short Limits page shows: what each person gets, what everyone shares, and how last month compares with it. Reads only. */

type Spent = { total: bigint };

/** How much more than half of the people used, of the limit; null when no one line holds for most of them. */
function mostUsed(totals: number[], limit: number): MostUsed | null {
  const most = (holds: (total: number) => boolean) => totals.filter(holds).length * 2 > totals.length;
  if (most((total) => total < limit / 3)) return 'under_a_third';
  if (most((total) => total < limit / 2)) return 'under_half';
  if (most((total) => total >= limit)) return 'all';
  if (most((total) => total > limit / 2)) return 'over_half';
  return null;
}

/**
 * How last month's use compares with the amount saved now. It says who used that much or more, never who was stopped: the amount
 * may have been another then, a person may have had extra on top of it, and a use can be turned away before the amount is reached.
 */
function comparedWithNow(rows: Spent[], limit: number | null): RanOut | undefined {
  if (limit === null || limit <= 0 || rows.length === 0) return undefined;
  const totals = rows.map((row) => Number(row.total));
  return { count: totals.filter((total) => total >= limit).length, of: totals.length, period: 'last month', most: mostUsed(totals, limit) };
}

export async function getLimitsOverview(now: Date = new Date()): Promise<LimitsOverview> {
  // Every saved value is read strictly: a read that fails fails the page, so it never says "Not set" or a recommended number for a saved one
  const [limits, settings, code] = await Promise.all([getServerLimitsOrThrow(), getMeterSettingsStrict(prisma), getCodeJobLimitsStrict()]);
  const grants = await grantsOverview(now, { limits, settings });
  const month = monthOf(now);
  const last = monthOf(new Date(month.start.getTime() - 1));

  const [apps] = await prisma.$queryRaw<Spent[]>`
    SELECT COALESCE(SUM("cost_micros"), 0)::bigint AS total FROM "meter_events"
    WHERE "pool" = 'chat' AND "kind" = 'app_use' AND "route" = 'app' AND "payer_kind" = 'universe'
      AND "occurred_at" >= ${month.start} AND "occurred_at" < ${month.end}
      AND COALESCE("detail"->>'capExempt', 'false') <> 'true'`;
  const spoken = await prisma.meterEvent.aggregate({ where: { kind: 'speech', payerKind: 'universe', occurredAt: { gte: month.start, lt: month.end } }, _sum: { quantity: true } });
  const envelope = await prisma.$transaction((tx) => envelopeIn(tx, now, settings));

  const appsLast = await prisma.$queryRaw<Spent[]>`
    SELECT COALESCE(SUM("cost_micros"), 0)::bigint AS total FROM "meter_events"
    WHERE "pool" = 'chat' AND "kind" = 'app_use' AND "route" = 'app' AND "payer_kind" = 'universe' AND "person_id" IS NOT NULL
      AND "occurred_at" >= ${last.start} AND "occurred_at" < ${last.end}
      AND COALESCE("detail"->>'capExempt', 'false') <> 'true'
    GROUP BY "person_id"`;
  const computersLast = await prisma.$queryRaw<Spent[]>`
    SELECT COALESCE(SUM("cost_micros"), 0)::bigint AS total FROM "meter_events"
    WHERE "pool" = 'computer' AND "payer_kind" = 'universe' AND "person_id" IS NOT NULL
      AND "occurred_at" >= ${last.start} AND "occurred_at" < ${last.end}
    GROUP BY "person_id"`;
  const [replies] = await prisma.$queryRaw<{ people: bigint }[]>`
    SELECT COUNT(DISTINCT "person_id")::bigint AS people FROM "limit_stops"
    WHERE "product" = 'replies' AND "reason" = 'person' AND "person_id" <> '' AND "day" >= ${month.start.toISOString().slice(0, 10)}::date`;

  const repliesOut = Number(replies?.people ?? 0);

  return {
    each: {
      aiReplies: grants.ai,
      computers: grants.money.computers,
      instant: grants.money.instant_apps,
      files: code.maxKeptBytesPerPerson,
      appUses: settings.appUseMemberCeilingMicros,
    },
    together: [
      { key: 'apps', limit: settings.appUseCeilingMicros, used: Number(apps?.total ?? 0) },
      // Without what is held for jobs still running, as the warnings at 50, 75 and 100% count it: the bar and the message agree
      { key: 'computers', limit: settings.poolCeilingMicros, used: envelope.totalMicros - envelope.reservedMicros },
      { key: 'voice', limit: settings.speechCeilingSeconds, used: Number(spoken._sum.quantity ?? 0) },
      { key: 'gifts', limit: grants.totals.budgetMicros, used: grants.totals.issuedMonthMicros },
    ],
    stats: {
      // Only those turned away are known for replies; nothing is said when the records hold none
      aiReplies: repliesOut > 0 ? { count: repliesOut, of: null, period: 'this month', most: null } : undefined,
      computers: comparedWithNow(computersLast, settings.memberAllowanceMicros),
      appUses: comparedWithNow(appsLast, settings.appUseMemberCeilingMicros),
    },
  };
}

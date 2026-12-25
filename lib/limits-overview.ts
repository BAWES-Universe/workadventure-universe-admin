import { prisma } from '@/lib/db';
import { overview as grantsOverview } from '@/lib/grants-admin';
import { getMeterSettingsStrict } from '@/lib/meter';
import { sharedLimits } from '@/lib/budget/state';
import type { ShareItem } from '@/lib/budget/values';
import { monthOf } from '@/lib/meter-values';
import { getCodeJobLimits } from '@/lib/workbench/state';
import type { LimitsOverview, RanOut, SharedKey, SharedLimit } from '@/lib/limits-overview-view';

/** What the short Limits page shows: what each person gets, what everyone shares, and how many ran out. Reads only. */

type Spent = { total: bigint };

/** The middle value of what people used, as a share of the limit; null when nobody used any. */
function middleShare(totals: number[], limit: number): number | null {
  if (totals.length === 0 || limit <= 0) return null;
  const sorted = [...totals].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)] / limit;
}

function ranOut(rows: Spent[], limit: number | null): RanOut | undefined {
  if (limit === null || limit <= 0 || rows.length === 0) return undefined;
  const totals = rows.map((row) => Number(row.total));
  return { ranOut: totals.filter((total) => total >= limit).length, of: totals.length, period: 'last month', middleShare: middleShare(totals, limit) };
}

export async function getLimitsOverview(now: Date = new Date()): Promise<LimitsOverview> {
  const [grants, settings, code] = await Promise.all([grantsOverview(now), getMeterSettingsStrict(prisma), getCodeJobLimits()]);
  const month = monthOf(now);
  const last = monthOf(new Date(month.start.getTime() - 1));

  // The shared card shows the very figures the 50%, 75% and 100% warnings are read from
  const shares = await sharedLimits(now);
  const shared = (key: SharedKey, item: ShareItem, limit: number | null): SharedLimit => {
    const row = shares.find((share) => share.item === item);
    return { key, limit, used: row?.used ?? 0, ...(row?.reached === 100 ? { full: true } : {}) };
  };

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
    WHERE "product" = 'replies' AND "person_id" <> '' AND "day" >= ${month.start.toISOString().slice(0, 10)}::date`;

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
      shared('apps', 'share_apps', settings.appUseCeilingMicros),
      shared('computers', 'share_computers', settings.poolCeilingMicros),
      shared('voice', 'share_speech', settings.speechCeilingSeconds),
      shared('gifts', 'share_gifts', grants.totals.budgetMicros),
    ],
    stats: {
      // Only those turned away are known for replies; nothing is said when the records hold none
      aiReplies: repliesOut > 0 ? { ranOut: repliesOut, of: null, period: 'this month', middleShare: null } : undefined,
      computers: ranOut(computersLast, settings.memberAllowanceMicros),
      appUses: ranOut(appsLast, settings.appUseMemberCeilingMicros),
    },
  };
}

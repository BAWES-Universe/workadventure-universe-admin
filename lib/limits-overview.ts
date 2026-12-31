import { PLATFORM_ACCOUNT_ID } from '@/lib/credit-funding';
import { prisma } from '@/lib/db';
import { overview as grantsOverview } from '@/lib/grants-admin';
import { REPLY_AMOUNT_SINCE_KEY, getServerLimitsOrThrow } from '@/lib/bot-limits';
import { stopsRecordedFrom } from '@/lib/limit-stops';
import { APP_AMOUNT_SINCE_KEY, getMeterSettingsStrict } from '@/lib/meter';
import { envelopeIn } from '@/lib/meter-allowance';
import { monthOf } from '@/lib/meter-values';
import { getCodeJobLimitsStrict } from '@/lib/workbench/state';
import type { LimitsOverview, MostUsed, RanOut } from '@/lib/limits-overview-view';

/** What the short Limits page shows: what each person gets, what everyone shares, and how last month compares with it. Reads only. */

type Spent = { person: string; total: bigint };

/**
 * How long before a month recording must have begun for the month to count. Migrations run before the new code serves, and the old one
 * goes on answering until the new one has taken over, keeping no stops.
 */
const ROLLOUT_MARGIN = 24 * 60 * 60 * 1000;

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
 * Last month, per person. How many ran out is counted from what was recorded when a limit turned them away, never worked out from
 * what they spent: they may have had extra, and a use can be turned away before it is all used. With no record of the whole month,
 * or when the amount has changed since (`stopped` is null), there is no count. "Most used" compares spending with the amount now, and
 * is about the same people as the count: one turned away having spent nothing is among them.
 */
function lastMonth(spent: Spent[], stopped: { person: string }[] | null, limit: number | null): RanOut | undefined {
  const people = new Set([...spent.map((row) => row.person), ...(stopped ?? []).map((row) => row.person)]);
  if (people.size === 0) return undefined;
  const used = new Map(spent.map((row) => [row.person, Number(row.total)]));
  const most = limit === null || limit <= 0 || spent.length === 0 ? null : mostUsed([...people].map((person) => used.get(person) ?? 0), limit);
  if (stopped === null && most === null) return undefined;
  return { count: stopped === null ? null : stopped.length, of: people.size, period: 'last month', most };
}

/** Whether what each person gets for App uses has been the amount saved now since `from`. */
async function sameAppAmountSince(from: Date): Promise<boolean> {
  const row = await prisma.appSetting.findUnique({ where: { key: APP_AMOUNT_SINCE_KEY } });
  return typeof row?.value !== 'string' || new Date(row.value) <= from;
}

/** The same for computers, whose amounts are kept with the day each began. */
async function sameComputerAmountSince(from: Date, now: Date, amount: number | null): Promise<boolean> {
  const changes = await prisma.meterAllowanceChange.findMany({ where: { effectiveFrom: { lte: now } }, orderBy: [{ effectiveFrom: 'asc' }, { createdAt: 'asc' }], select: { effectiveFrom: true, allowanceMicros: true } });
  if (changes.length === 0) return true;
  const atStart = changes.filter((change) => change.effectiveFrom <= from).at(-1);
  const since = changes.filter((change) => change.effectiveFrom > from);
  return !!atStart && [atStart, ...since].every((change) => (change.allowanceMicros === null ? null : Number(change.allowanceMicros)) === amount);
}

export async function getLimitsOverview(now: Date = new Date()): Promise<LimitsOverview> {
  // Every saved value is read strictly: a read that fails fails the page, so it never says "Not set" or a recommended number for a saved one
  const [limits, settings, code] = await Promise.all([getServerLimitsOrThrow(), getMeterSettingsStrict(prisma), getCodeJobLimitsStrict()]);
  const [grants, platform] = await Promise.all([
    grantsOverview(now, { limits, settings }),
    prisma.fundingAccount.findUnique({ where: { id: PLATFORM_ACCOUNT_ID }, select: { budgetMicros: true } }),
  ]);
  const month = monthOf(now);
  const last = monthOf(new Date(month.start.getTime() - 1));

  const [apps] = await prisma.$queryRaw<{ total: bigint }[]>`
    SELECT COALESCE(SUM("cost_micros"), 0)::bigint AS total FROM "meter_events"
    WHERE "pool" = 'chat' AND "kind" = 'app_use' AND "route" = 'app' AND "payer_kind" = 'universe'
      AND "occurred_at" >= ${month.start} AND "occurred_at" < ${month.end}
      AND COALESCE("detail"->>'capExempt', 'false') <> 'true'`;
  const spoken = await prisma.meterEvent.aggregate({ where: { kind: 'speech', payerKind: 'universe', occurredAt: { gte: month.start, lt: month.end } }, _sum: { quantity: true } });
  const envelope = await prisma.$transaction((tx) => envelopeIn(tx, now, settings));

  const appsLast = await prisma.$queryRaw<Spent[]>`
    SELECT "person_id" AS person, COALESCE(SUM("cost_micros"), 0)::bigint AS total FROM "meter_events"
    WHERE "pool" = 'chat' AND "kind" = 'app_use' AND "route" = 'app' AND "payer_kind" = 'universe' AND "person_id" IS NOT NULL
      AND "occurred_at" >= ${last.start} AND "occurred_at" < ${last.end}
      AND COALESCE("detail"->>'capExempt', 'false') <> 'true'
    GROUP BY "person_id"`;
  const computersLast = await prisma.$queryRaw<Spent[]>`
    SELECT "person_id" AS person, COALESCE(SUM("cost_micros"), 0)::bigint AS total FROM "meter_events"
    WHERE "pool" = 'computer' AND "payer_kind" = 'universe' AND "person_id" IS NOT NULL
      AND "occurred_at" >= ${last.start} AND "occurred_at" < ${last.end}
    GROUP BY "person_id"`;
  // Who their own limit turned away last month. Kept only from when recording began, so an earlier month has no answer. The line sits
  // under "With the amount you have now", so there is none either when that amount has become another since that month began
  const since = await stopsRecordedFrom();
  const recorded = since !== null && since.getTime() + ROLLOUT_MARGIN <= last.start.getTime();
  const days = { from: last.start.toISOString().slice(0, 10), to: last.end.toISOString().slice(0, 10) };
  const appsStopped = recorded && (await sameAppAmountSince(last.start))
    ? await prisma.$queryRaw<{ person: string }[]>`
        SELECT DISTINCT "person_id" AS person FROM "limit_stops"
        WHERE "product" = 'apps' AND "reason" = 'person' AND "person_id" <> '' AND "day" >= ${days.from}::date AND "day" < ${days.to}::date`
    : null;
  // A computer job is turned away before it starts (limit_stops), paused while it runs, or ended
  const computersStopped = recorded && (await sameComputerAmountSince(last.start, now, settings.memberAllowanceMicros))
    ? await prisma.$queryRaw<{ person: string }[]>`
        SELECT "person_id" AS person FROM "limit_stops"
        WHERE "product" = 'computer' AND "reason" = 'person' AND "person_id" <> '' AND "day" >= ${days.from}::date AND "day" < ${days.to}::date
        UNION SELECT "person_id" FROM "computer_jobs" WHERE "ended_by" = 'allowance' AND "ended_at" >= ${last.start} AND "ended_at" < ${last.end}
        UNION SELECT j."person_id" FROM "computer_job_pauses" p JOIN "computer_jobs" j ON j."id" = p."job_id"
          WHERE p."why" = 'allowance' AND p."at" >= ${last.start} AND p."at" < ${last.end}`
    : null;
  // Under "With the amount you have now" too: only those turned away since the number became what it is
  const replySince = await prisma.appSetting.findUnique({ where: { key: REPLY_AMOUNT_SINCE_KEY } });
  const repliesFrom = new Date(Math.max(month.start.getTime(), typeof replySince?.value === 'string' ? Date.parse(replySince.value) || 0 : 0));
  const [replies] = await prisma.$queryRaw<{ people: bigint }[]>`
    SELECT COUNT(DISTINCT "person_id")::bigint AS people FROM "limit_stops"
    WHERE "product" = 'replies' AND "reason" = 'person' AND "person_id" <> '' AND "day" >= ${month.start.toISOString().slice(0, 10)}::date
      AND "last_at" >= ${repliesFrom}`;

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
      { key: 'gifts', limit: grants.totals.budgetMicros, used: grants.totals.issuedMonthMicros, ...(platform?.budgetMicros != null ? { accountBudget: true } : {}) },
    ],
    stats: {
      // Only those turned away are known for replies; nothing is said when the records hold none
      aiReplies: repliesOut > 0 ? { count: repliesOut, of: null, period: 'this month', most: null } : undefined,
      computers: lastMonth(computersLast, computersStopped, settings.memberAllowanceMicros),
      appUses: lastMonth(appsLast, appsStopped, settings.appUseMemberCeilingMicros),
    },
  };
}

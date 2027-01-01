import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { extrasByPerson } from '@/lib/limit-extras';
import { getMeterSettingsStrict } from '@/lib/meter';
import { monthOf } from '@/lib/meter-values';
import { RATE_MICROS } from '@/lib/composio-rates';
import type { LimitStopReason } from '@/lib/limit-stops';

/**
 * This month's use of connected ready-made Apps against the two monthly limits, for the admin Limits page: what was used by everyone
 * and by each person, who has run out, and what was turned away; and the same for the speech Universe AI pays for. Each is counted the
 * way its limit counts it (lib/app-use-cap.ts, lib/speech-cap.ts).
 */

/** How many of the month's heaviest users are listed; anyone a limit turned away is listed as well. */
const TOP_PEOPLE = 20;

/** What a limit can no longer cover: less than the cheapest paid step is left. */
const cheapestStep = (override: number | null): number => override ?? Math.min(...Object.values(RATE_MICROS).filter((micros) => micros > 0));

export interface AppUsePerson {
  id: string;
  name: string;
  usedMicros: number;
  steps: number;
  /** Their own limit now: the usual, plus any extra they were given. Null when nobody has set the usual. */
  limitMicros: number | null;
  /** Less than one paid step is left of their own limit. */
  atLimit: boolean;
  /** Times a limit turned them away this month, by why, and the last time. */
  stopped: { reason: LimitStopReason; times: number; lastAt: string }[];
}

export interface AppUseReport {
  month: { start: string; end: string };
  everyone: { usedMicros: number; limitMicros: number | null; atLimit: boolean };
  memberLimitMicros: number | null;
  people: AppUsePerson[];
  /** Speech Universe AI paid for this month, and the times a speech limit turned a use away. */
  speech: { usedSeconds: number; stoppedTimes: number; lastStoppedAt: string | null };
}

/** The lines the Apps limit counts: ready-made Apps on Universe's money, leaving out a person's own sign-in. */
const COUNTED_APP_USE = Prisma.sql`"pool" = 'chat' AND "kind" = 'app_use' AND "route" = 'app' AND "payer_kind" = 'universe' AND COALESCE("detail"->>'capExempt', 'false') <> 'true'`;

/** How fast the Apps limit is being used up: from the same lines it counts. */
export async function getAppLimitPace(since: Date, now: Date): Promise<{ used: number; unpriced: number; firstAt: Date | null }> {
  const [[recent], [first]] = await Promise.all([
    prisma.$queryRaw<{ used: bigint; unpriced: number }[]>`
      SELECT COALESCE(SUM("cost_micros"), 0)::bigint AS used, (COUNT(*) FILTER (WHERE "cost_micros" IS NULL))::int AS unpriced FROM "meter_events"
      WHERE ${COUNTED_APP_USE} AND "occurred_at" >= ${since} AND "occurred_at" <= ${now}`,
    prisma.$queryRaw<{ first: Date | null }[]>`SELECT MIN("occurred_at") AS first FROM "meter_events" WHERE ${COUNTED_APP_USE}`,
  ]);
  return { used: Number(recent?.used ?? 0), unpriced: recent?.unpriced ?? 0, firstAt: first?.first ?? null };
}

export async function getAppUseReport(now: Date = new Date()): Promise<AppUseReport> {
  const settings = await getMeterSettingsStrict(prisma);
  const month = monthOf(now);
  const used = await prisma.$queryRaw<{ person_id: string | null; total: bigint; steps: bigint }[]>`
    SELECT "person_id", COALESCE(SUM("cost_micros"), 0)::bigint AS total, COALESCE(SUM("quantity"), 0)::bigint AS steps FROM "meter_events"
    WHERE ${COUNTED_APP_USE} AND "occurred_at" >= ${month.start} AND "occurred_at" < ${month.end}
    GROUP BY "person_id" ORDER BY total DESC`;
  const first = month.start.toISOString().slice(0, 10);
  const next = month.end.toISOString().slice(0, 10);
  const stops = await prisma.$queryRaw<{ person_id: string; reason: LimitStopReason; times: bigint; last_at: Date }[]>`
    SELECT "person_id", "reason", SUM("times")::bigint AS times, MAX("last_at") AS last_at FROM "limit_stops"
    WHERE "product" = 'apps' AND "day" >= ${first}::date AND "day" < ${next}::date
    GROUP BY "person_id", "reason"`;
  const spoken = await prisma.meterEvent.aggregate({ where: { kind: 'speech', payerKind: 'universe', occurredAt: { gte: month.start, lt: month.end } }, _sum: { quantity: true } });
  const [speechStops] = await prisma.$queryRaw<{ times: bigint; last_at: Date | null }[]>`
    SELECT COALESCE(SUM("times"), 0)::bigint AS times, MAX("last_at") AS last_at FROM "limit_stops"
    WHERE "product" = 'speech' AND "day" >= ${first}::date AND "day" < ${next}::date`;

  const byPerson = new Map(used.filter((row) => row.person_id).map((row) => [row.person_id as string, row]));
  const ids = new Set<string>([...byPerson.keys()].slice(0, TOP_PEOPLE));
  for (const stop of stops) if (stop.person_id) ids.add(stop.person_id);
  // Everyone who has used theirs up is listed and counted, however many: the page says how many ran out
  const step = cheapestStep(settings.appUseMicros);
  // A saved zero price lets calls continue even if an earlier paid step used the whole allowance.
  const out = (limit: number | null, total: number) => step > 0 && limit !== null && total + step > limit;
  // Each person's own limit: the usual, plus any extra they were given
  const extras = await extrasByPerson('apps', now);
  const theirs = (id: string) => (settings.appUseMemberCeilingMicros === null ? null : settings.appUseMemberCeilingMicros + (extras.get(id) ?? 0));
  for (const [id, row] of byPerson) if (out(theirs(id), Number(row.total))) ids.add(id);
  // Grouped once: every listed person looking through every stop row would grow with the square of those stopped
  const stopsOf = new Map<string, typeof stops>();
  for (const stop of stops) stopsOf.set(stop.person_id, [...(stopsOf.get(stop.person_id) ?? []), stop]);
  const users = ids.size ? await prisma.user.findMany({ where: { id: { in: [...ids] } }, select: { id: true, name: true, email: true } }) : [];
  const names = new Map(users.map((user) => [user.id, user.name || user.email || 'Someone without a name']));

  const people = [...ids]
    .map((id): AppUsePerson => {
      const row = byPerson.get(id);
      const total = Number(row?.total ?? 0);
      return {
        id,
        name: names.get(id) ?? 'A removed account',
        usedMicros: total,
        steps: Number(row?.steps ?? 0),
        limitMicros: theirs(id),
        atLimit: out(theirs(id), total),
        stopped: (stopsOf.get(id) ?? []).map((stop) => ({ reason: stop.reason, times: Number(stop.times), lastAt: stop.last_at.toISOString() })),
      };
    })
    .sort((a, b) => Number(b.atLimit || b.stopped.length > 0) - Number(a.atLimit || a.stopped.length > 0) || b.usedMicros - a.usedMicros);

  const everyone = used.reduce((sum, row) => sum + Number(row.total), 0);
  return {
    month: { start: month.start.toISOString(), end: month.end.toISOString() },
    everyone: { usedMicros: everyone, limitMicros: settings.appUseCeilingMicros, atLimit: out(settings.appUseCeilingMicros, everyone) },
    memberLimitMicros: settings.appUseMemberCeilingMicros,
    people,
    speech: { usedSeconds: Number(spoken._sum.quantity ?? 0), stoppedTimes: Number(speechStops?.times ?? 0), lastStoppedAt: speechStops?.last_at?.toISOString() ?? null },
  };
}

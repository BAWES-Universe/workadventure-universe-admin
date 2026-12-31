import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { ANONYMOUS_RENDERS_PER_MINUTE, OPEN_ROWS_PER_MINUTE } from './facts';
import { discloseOpens, type OpenDay, type OpenPopulation } from './open-report';

// Same published receipt life as render.ts. Wait for the last receipt before closing a day.
// https://github.com/oauth-wg/oauth-v2-1/blob/main/draft-ietf-oauth-v2-1.md#L1819-L1824
const RECEIPT_MINUTES = 10;

// The game's saved device time zone (lib/user-preferences.ts), or UTC when unset or invalid.
// No browser-supplied zone, dates or time-of-day filter on the report endpoint.
const eligible = Prisma.sql`
  a.owner_id IS NOT NULL AND a.open_scope IN ('chat','link','public')
  AND (a.chat_ref IS NOT NULL OR (a.open_scope IN ('link','public') AND a.published_version IS NOT NULL)
       OR (a.open_scope = 'link' AND a.follows_latest))
  AND (a.expires_at IS NULL OR a.expires_at > CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`;

export const visibleToMaker = (owner: string) => Prisma.sql`a.owner_id = ${owner} AND ${eligible}`;

type Candidate = { id: string; zone: string; until: string; since: string | null };

// A single coverage date for the service, never the date of an individual's first visit.
async function coverage(): Promise<Date | null> {
  const [table] = await prisma.$queryRaw<{ exists: boolean }[]>`SELECT to_regclass('_prisma_migrations') IS NOT NULL AS exists`;
  if (!table.exists) return null;
  const [row] = await prisma.$queryRaw<{ start: Date | null }[]>`
    SELECT min(finished_at) AS start FROM _prisma_migrations
    WHERE migration_name = '20261217010000_artifact_facts' AND rolled_back_at IS NULL`;
  return row.start;
}

// Only counts leave the database. Distinct accounts are computed ONCE per snapshot directly
// from the retained render record. Summing daily distinct counts would double count return visits.
async function readDays(tx: Prisma.TransactionClient, { id, zone, until }: Candidate) {
  const rows = await tx.$queryRaw<(OpenDay & Omit<OpenPopulation, 'all'>)[]>`
    WITH openings AS (
      SELECT ((f.occurred_at AT TIME ZONE 'UTC') AT TIME ZONE ${zone})::date AS local_day,
        f.surface, f.user_id, f.anonymous_rendered_at,
        CASE WHEN f.viewer = 'guest' AND f.user_id IS NULL THEN f.anonymous_rendered_at IS NOT NULL
             WHEN f.viewer = 'person' AND u.id IS NOT NULL AND NOT u.is_guest AND u.id <> a.owner_id
             THEN f.verified_rendered_at IS NOT NULL ELSE false END AS counted,
        count(*) OVER (PARTITION BY f.version, date_trunc('minute', f.occurred_at)) AS bucket,
        count(f.anonymous_rendered_at) OVER (PARTITION BY f.version ORDER BY f.anonymous_rendered_at
          RANGE BETWEEN INTERVAL '1 minute' PRECEDING AND CURRENT ROW) AS guests
      FROM artifact_facts f JOIN artifacts a ON a.id = f.artifact_id
      LEFT JOIN users u ON u.id = f.user_id
      WHERE f.artifact_id = ${id} AND f.action = 'open'
    ), closed AS (
      SELECT *, CASE WHEN counted THEN user_id END AS person FROM openings WHERE local_day < ${until}::date
    )
    SELECT local_day::text AS day,
      count(*) FILTER (WHERE counted AND surface = 'game')::int AS game,
      count(*) FILTER (WHERE counted AND surface = 'public')::int AS public,
      coalesce(bool_or(bucket >= ${OPEN_ROWS_PER_MINUTE} OR (anonymous_rendered_at IS NOT NULL
        AND guests >= ${ANONYMOUS_RENDERS_PER_MINUTE})), false) AS capped,
      count(DISTINCT person)::int AS people,
      count(DISTINCT person) FILTER (WHERE surface = 'game')::int AS "gamePeople",
      count(DISTINCT person) FILTER (WHERE surface = 'public')::int AS "publicPeople",
      count(DISTINCT person) FILTER (WHERE local_day >= ${until}::date - 7)::int AS week,
      count(DISTINCT person) FILTER (WHERE local_day >= ${until}::date - 30)::int AS month,
      count(DISTINCT person) FILTER (WHERE local_day < ${until}::date - 7 AND local_day >= ${until}::date - 30)::int AS middle,
      count(DISTINCT person) FILTER (WHERE local_day < ${until}::date - 30)::int AS older
    FROM closed GROUP BY GROUPING SETS ((local_day), ()) ORDER BY local_day NULLS LAST`;
  const population = rows.pop();
  if (!population) throw new Error('Missing opening totals.');
  return { days: rows.filter((d) => d.game || d.public || d.capped), population: { ...population, all: population.people } };
}

async function build(candidate: Candidate): Promise<boolean> {
  const { id, zone, until, since } = candidate;
  return prisma.$transaction(async (tx) => {
    const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtextextended('open-report:' || ${id}, 0)) AS acquired`;
    if (!lock.acquired) return false;
    const [due] = await tx.$queryRaw<{ id: string }[]>`
      SELECT a.id FROM artifacts a LEFT JOIN artifact_open_reports r ON r.artifact_id = a.id
      WHERE a.id = ${id} AND ${eligible} AND (r.until_day IS NULL OR r.until_day < ${until}::date OR r.zone <> ${zone})`;
    if (!due) return false;
    const { days, population } = await readDays(tx, candidate);
    // Full buckets are conservative lower bounds. Once unrendered rows expire there is
    // no way to reconstruct that cap, so preserve it even on days with no renders.
    const caps = await tx.$queryRaw<{ day: string }[]>`
      SELECT d.day::text AS day FROM artifact_open_days d JOIN artifact_open_reports r USING (artifact_id)
      WHERE d.artifact_id = ${id} AND r.zone = ${zone} AND d.capped`;
    const byDay = new Map<string, OpenDay>(days.map((day) => [day.day, day]));
    for (const { day } of caps) {
      const existing = byDay.get(day);
      if (existing) existing.capped = true;
      else byDay.set(day, { day, capped: true, game: 0, public: 0, people: 0, gamePeople: 0, publicPeople: 0 });
    }
    const totals = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
    const report = discloseOpens(totals, population, until, since);
    await tx.$executeRaw`
      INSERT INTO artifact_open_reports (artifact_id, zone, until_day, report)
      VALUES (${id}, ${zone}, ${until}::date, ${JSON.stringify(report)}::jsonb)
      ON CONFLICT (artifact_id) DO UPDATE SET zone = excluded.zone, until_day = excluded.until_day, report = excluded.report`;
    await tx.$executeRaw`
      WITH days AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(totals)}::jsonb) AS d(day date, game int, public int, capped boolean)
      ), written AS (
        INSERT INTO artifact_open_days AS old (artifact_id, day, game, public, capped)
        SELECT ${id}, day, game, public, capped FROM days
        ON CONFLICT (artifact_id, day) DO UPDATE SET game = excluded.game, public = excluded.public, capped = excluded.capped
        WHERE (old.game, old.public, old.capped) IS DISTINCT FROM (excluded.game, excluded.public, excluded.capped)
      )
      DELETE FROM artifact_open_days WHERE artifact_id = ${id} AND day NOT IN (SELECT day FROM days)`;
    return true;
  });
}

/** Startup is the backfill. Subsequent sweeps only visit missing or out-of-date reports. */
export async function sweepOpenReports(now = new Date(), only?: string): Promise<number> {
  const began = await coverage();
  const pending = await prisma.$queryRaw<Candidate[]>`
    WITH makers AS (
      SELECT a.id, a.created_at, coalesce(z.name, 'UTC') AS zone
      FROM artifacts a
      LEFT JOIN user_preferences p ON p.user_id = a.owner_id AND p.key = 'timeZone'
      LEFT JOIN pg_timezone_names z ON z.name = p.value #>> '{}'
      WHERE ${eligible} ${only ? Prisma.sql`AND a.id = ${only}` : Prisma.empty}
    ), local_dates AS (
      SELECT id, zone,
        ((${now.toISOString()}::timestamptz - make_interval(mins => ${RECEIPT_MINUTES}::int)) AT TIME ZONE zone)::date AS cutoff,
        CASE WHEN created_at < (${began?.toISOString() ?? null}::timestamptz AT TIME ZONE 'UTC')
          THEN ((${began?.toISOString() ?? null}::timestamptz AT TIME ZONE zone)::date)::text END AS since FROM makers
    )
    SELECT m.id, m.zone, m.cutoff::text AS until, m.since FROM local_dates m
    LEFT JOIN artifact_open_reports r ON r.artifact_id = m.id
    WHERE r.until_day IS NULL OR r.until_day < m.cutoff OR r.zone <> m.zone ORDER BY m.id`;
  let written = 0;
  let failed = false;
  for (const candidate of pending) {
    try {
      if (await build(candidate)) written++;
    } catch {
      failed = true;
    }
  }
  if (failed) throw new Error('Some opening counts could not be updated. Orbit will try again.');
  return written;
}

// Same hourly cadence as Orbit's facts sweep. A local day is built at most once unless
// erasure or a change of zone invalidates it.
// https://github.com/BAWES-Universe/workadventure-universe-admin/blob/6467cd15/lib/artifact-analytics/facts.ts
let started = false;
export function startOpenReports() {
  if (started) return;
  started = true;
  const run = async () => {
    try {
      await sweepOpenReports();
    } catch {
      console.warn('[Apps] Could not update opening counts. Orbit will try again.');
    } finally {
      setTimeout(run, 60 * 60_000).unref();
    }
  };
  void run();
}

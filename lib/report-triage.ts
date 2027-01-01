/**
 * What happens to Brick report problems by themselves: a fix going live, an ignored problem getting worse, a quiet one closing after 30
 * days, the words and details of closed ones going after 90, and admins being told at once when one turns High or comes back after a fix
 * (the same way they are told of a reported community page). Run on a timer, and right after a report arrives.
 */
import * as Sentry from '@sentry/nextjs';
import { Prisma } from '@prisma/client';
import { ALERT_TRANSACTION_OPTIONS, tellSentry } from '@/lib/computer-alerts';
import { prisma } from '@/lib/db';
import { allProblems, lockProblems, moveProblem, runningOrbit, withdrawUndelivered, type ProblemRow } from './brick-reports';
import { gotWorse, quietEnough } from './report-level';
import { versionAtLeast, VERSION } from './report-codes';

const DAY = 24 * 60 * 60 * 1000;
/** How long the person's own words, the hidden person code and the details of each report stay after a problem closes. */
export const DETAILS_KEPT_DAYS = 90;
export const TRIAGE_SWEEP_MS = 5 * 60 * 1000;

/**
 * A rolled back Orbit fix stops being marked live once no Orbit that has it has said so for this long. Longer than a rollout with old and
 * new copies side by side, so one older copy changes nothing.
 */
export const ORBIT_HOLD_MS = 3 * TRIAGE_SWEEP_MS;
const ORBIT_RENEW_MS = 60 * 1000;

/**
 * A fix in Orbit is live while the running Orbit has it (`liveAt` is when one last said so); one a setting made is live as soon as it is
 * said. A game fix waits for the game. Returns the releases of Orbit fixes that this Orbit has.
 */
export async function markOrbitFixesLive(now: Date): Promise<string[]> {
  const running = runningOrbit();
  await prisma.brickReportProblem.updateMany({ where: { state: 'fixed', liveAt: null, fixKind: 'setting' }, data: { liveAt: now } });
  const named = await prisma.brickReportProblem.groupBy({ by: ['release'], where: { state: 'fixed', fixKind: 'orbit', release: { not: null } } });
  const held = named.map((one) => one.release as string).filter((fix) => !!running && VERSION.test(fix) && versionAtLeast(running, fix));
  await prisma.brickReportProblem.updateMany({
    where: { state: 'fixed', fixKind: 'orbit', release: { in: held }, OR: [{ liveAt: null }, { liveAt: { lt: new Date(now.getTime() - ORBIT_RENEW_MS) } }] },
    data: { liveAt: now },
  });
  // Not said for a while, and this Orbit does not have it: it was rolled back
  await prisma.brickReportProblem.updateMany({
    where: { state: 'fixed', fixKind: 'orbit', release: { notIn: held }, liveAt: { lt: new Date(now.getTime() - ORBIT_HOLD_MS) } },
    data: { liveAt: null },
  });
  return held;
}

/** Ignored until it gets worse: back to New when its level goes up, or when as many new people as before have it, at least 2. */
async function bringBackWorse(now: Date, only?: string): Promise<void> {
  const ignored = await prisma.brickReportProblem.findMany({ where: { state: 'ignored', ...(only ? { id: only } : {}) }, select: { id: true, ignoredLevel: true, stateAt: true } });
  if (ignored.length === 0) return;
  const rows = await allProblems(now, null, ignored.map((one) => one.id));
  for (const row of rows) {
    const then = ignored.find((one) => one.id === row.id);
    const since = row.sinceClosed;
    if (!since || since.reports === 0) continue;
    if (gotWorse({ level: (then?.ignoredLevel ?? null) as ProblemRow['level'], people: since.peopleThen }, { level: row.rulesLevel, newPeople: since.people })) await moveProblem(row.id, { to: 'new', ignoredSince: then?.stateAt ?? null }, null, now);
  }
}

/** Low and Medium close by themselves as "No longer reported" after 30 quiet days. */
async function closeQuiet(now: Date): Promise<void> {
  const open = await prisma.brickReportProblem.findMany({ where: { state: 'new', sameAsId: null, kind: { not: 'idea' } }, select: { id: true } });
  for (const row of await allProblems(now, null, open.map((one) => one.id))) {
    if (!quietEnough({ state: row.state, kind: row.kind, level: row.level, lastSeenAt: new Date(row.lastSeenAt) }, now)) continue;
    await prisma.$transaction(async (tx) => {
      await lockProblems(tx);
      // Still New and still quiet: a report that arrived since keeps it open, and so does a level set to High since
      await tx.brickReportProblem.updateMany({
        where: { id: row.id, state: 'new', lastSeenAt: { lte: new Date(row.lastSeenAt) }, OR: [{ levelByHand: null }, { levelByHand: { not: 'high' } }] },
        data: { state: 'quiet', stateAt: now, closedAt: now, closedById: null, cameBack: false, reopenedByNote: false },
      });
    });
  }
}

/**
 * 90 days after a problem closes, the person's own words, the hidden person code and the details of its older reports go, whether or not
 * its fix has gone live: the days count from the closing alone (`liveAt` is renewed for as long as a release has the fix). Counts, dates
 * and report numbers stay: each person code becomes one that nobody can work back from (a random salt, thrown away), the owner's own
 * reports fall back to "one owner", and a report whose step worked later is kept as slowed.
 */
export async function forgetOldDetails(now: Date): Promise<number> {
  const before = new Date(now.getTime() - DETAILS_KEPT_DAYS * DAY);
  return prisma.$executeRaw(Prisma.sql`
    WITH salt AS MATERIALIZED (SELECT gen_random_uuid()::text AS s),
    old AS (
      SELECT n.id FROM brick_report_problems p
        JOIN brick_report_problems m ON COALESCE(m.same_as_id, m.id) = p.id
        JOIN brick_report_notes n ON n.problem_id = m.id
      WHERE p.state IN ('fixed', 'ignored', 'not_planned', 'not_a_problem', 'quiet') AND p.closed_at < ${before} AND n.created_at < ${before}
        AND (n.words <> '' OR n.context IS NOT NULL OR n.owner_hash IS NOT NULL OR (n.person_key IS NOT NULL AND n.person_key NOT LIKE 'x:%' AND n.person_key <> 'g:'))
    )
    UPDATE brick_report_notes n SET words = '', words_at = NULL,
      effect = CASE WHEN n.effect = 'stopped' AND (n.context->'run'->>'workedLater') IS NOT DISTINCT FROM 'true' THEN 'slowed' ELSE n.effect END,
      context = NULL,
      person_key = CASE
        WHEN n.owner_hash IS NOT NULL OR n.person_key IS NULL THEN NULL
        WHEN n.person_key LIKE 'g:%' THEN 'g:'
        WHEN n.person_key LIKE 'x:%' THEN n.person_key
        ELSE 'x:' || left(encode(sha256(convert_to((SELECT s FROM salt) || n.person_key, 'UTF8')), 'hex'), 32) END,
      owner_hash = NULL
    WHERE n.id IN (SELECT id FROM old)`);
}

// With no Sentry client, or one with no transport, nothing can be delivered: the alert stays due and is not recorded as told
function canDeliver(): boolean {
  const client = Sentry.getClient?.();
  return Boolean(client && (client.getDsn?.() || client.getTransport?.()));
}

/** Nothing but the words and the problem's id: no report, person or Brick. */
function alert(message: string): void {
  console.warn(message);
  Sentry.withScope((scope) => {
    scope.clear();
    scope.addEventProcessor(({ event_id, timestamp, environment, release }) => ({ event_id, timestamp, environment, release, message, level: 'warning' }));
    Sentry.captureMessage(message, 'warning');
  });
}

/**
 * Told once (lib/computer-alerts): under a lock of this problem's alerts, so two processes never both send, and marked only after Sentry
 * confirms. A send that fails, or a process that stops half way, leaves no mark, and the next sweep tells it again. No row is locked while
 * it sends, so reports keep coming in.
 */
async function tell(row: { id: string }, mark: 'highToldAt' | 'backToldAt', from: Date | null, now: Date, message: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const [lock] = await tx.$queryRaw<[{ held: boolean }]>`SELECT pg_try_advisory_xact_lock(hashtextextended(${'brick-report-tell:' + row.id}, 0)) AS held`;
    if (!lock.held) return;
    const due = await tx.brickReportProblem.count({ where: { id: row.id, [mark]: from } });
    if (!due) return;
    try {
      await tellSentry(() => alert(message));
    } catch {
      return;
    }
    await tx.brickReportProblem.updateMany({ where: { id: row.id, [mark]: from }, data: { [mark]: now } });
  }, ALERT_TRANSACTION_OPTIONS);
}

/** Admins are told at once when a problem turns High by the rule, and when one comes back after a fix. */
export async function tellAdmins(now: Date, only?: string): Promise<void> {
  if (!canDeliver()) return;
  const open = await prisma.brickReportProblem.findMany({
    where: { sameAsId: null, ...(only ? { id: only } : {}), OR: [{ state: { in: ['new', 'working'] } }, { highToldAt: { not: null } }] },
    select: { id: true, highToldAt: true, backToldAt: true, stateAt: true },
  });
  for (const row of await allProblems(now, null, open.map((one) => one.id))) {
    const told = open.find((one) => one.id === row.id)!;
    const high = row.rulesLevel === 'high' && (row.tab === 'new' || row.tab === 'working');
    // No longer High: the next time it turns High is told again
    if (!high && told.highToldAt) await prisma.brickReportProblem.updateMany({ where: { id: row.id, highToldAt: told.highToldAt }, data: { highToldAt: null } });
    if (row.state === 'new' && row.cameBack && (!told.backToldAt || (told.stateAt && told.backToldAt < told.stateAt))) {
      await tell(row, 'backToldAt', told.backToldAt, now, 'Brick problem came back after a fix: ' + row.id);
    }
    if (high && !told.highToldAt) await tell(row, 'highToldAt', null, now, 'Brick problem is High: ' + row.id);
  }
}

/** Looked at right after a report is accepted on this problem. */
export async function afterReport(problemId: string, now: Date): Promise<void> {
  await bringBackWorse(now, problemId);
  await tellAdmins(now, problemId);
}

export async function sweepReports(now: Date = new Date()): Promise<void> {
  await withdrawUndelivered(now);
  await markOrbitFixesLive(now);
  await bringBackWorse(now);
  await closeQuiet(now);
  await forgetOldDetails(now);
  await tellAdmins(now);
}

const KEY = Symbol.for('universe.brick-reports.sweep');
const timers = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

export function startBrickReportSweep(run: () => Promise<void> = sweepReports) {
  if (timers[KEY]) return;
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await run();
    } catch {
      // Everything stays due for the next run. A driver or SDK error could contain private data.
      console.error('[Brick reports] Could not sweep the problems.');
    } finally {
      running = false;
    }
  }, TRIAGE_SWEEP_MS);
  timer.unref?.();
  timers[KEY] = timer;
}

export function stopBrickReportSweep() {
  clearInterval(timers[KEY]);
  delete timers[KEY];
}

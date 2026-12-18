import { prisma } from './db';
import { RECEIPT_WAIT_MS, type ReportEffect } from './brick-reports';
import { EVENT_KEY, VERSION, reportTool, reasonsFor, versionAtLeast } from './report-codes';

const active = { takenBackAt: null, deliveredAt: { not: null } };

/** One observation per accepted reference. Receipt delivery, words and status can race without adding jobs.
 * The random event key remains stable over a lost response, independently of any receipt or grouping key. */
export async function claimDiagnostic(now: Date) {
  const eligible = {
    ...active, sentryEventId: null, eventKey: { not: null },
    OR: [{ eventLease: null }, { eventLease: { lte: now } }],
  };
  const row = await prisma.brickReportNote.findFirst({
    where: eligible, orderBy: { createdAt: 'asc' },
    select: { id: true, kind: true, area: true, operation: true, failure: true, retried: true, code: true, context: true, eventKey: true },
  });
  if (!row?.eventKey || !row.code || !EVENT_KEY.test(row.eventKey) || !reasonsFor(row.operation, row.failure).includes(row.code)) return null;
  const lease = await prisma.brickReportNote.updateMany({
    where: { ...eligible, id: row.id },
    data: { eventLease: new Date(now.getTime() + RECEIPT_WAIT_MS) },
  });
  if (!lease.count) return null;
  const version = (row.context as { gameVersion?: string } | null)?.gameVersion;
  return {
    key: row.eventKey, kind: row.kind, area: row.area, tool: reportTool(row.operation),
    failure: row.failure, retried: row.retried, code: row.code,
    ...(version && VERSION.test(version) ? { release: version } : {}),
  };
}

export async function acknowledgeDiagnostic(key: string) {
  await prisma.brickReportNote.updateMany({
    where: { ...active, eventKey: key, eventLease: { not: null }, sentryEventId: null },
    data: { sentryEventId: key, eventLease: null },
  });
}

/** The bot service attests the release actually running: a fix is live once that release is the fix's or a later one.
 * Nothing here issues a grant, starts a job or looks up a sender from the words of the report. */
export async function claimFixNotice(release: string | undefined, now: Date) {
  if (release && VERSION.test(release)) {
    // The release that runs is the fix's, or a later one: a production that jumps from v1.44.3 to v1.44.5 still has the fix entered as v1.44.4
    const waiting = await prisma.brickReportProblem.findMany({
      where: { state: 'fixed', liveAt: null, release: { not: null } },
      select: { id: true, release: true },
      take: 500,
    });
    for (const fix of waiting) {
      if (fix.release && VERSION.test(fix.release) && versionAtLeast(release, fix.release)) {
        await prisma.brickReportProblem.updateMany({ where: { id: fix.id, state: 'fixed', release: fix.release, liveAt: null }, data: { liveAt: now } });
      }
    }
  }
  // Recheck withdrawal, deletion, ownership and live status as part of the claim itself.
  // The owner can have several Bricks, but only one transaction per problem and release.
  const lease = new Date(now.getTime() + RECEIPT_WAIT_MS);
  const rows = await prisma.$queryRaw<Array<{ key: string; botId: string; address: string; release: string }>>`
    WITH eligible AS (
      SELECT n.created_at, n.bot_id, u.matrix_chat_id, p.release,
             encode(sha256(convert_to(p.id || '|' || p.release || '|' || u.id,'UTF8')), 'hex') AS key
      FROM brick_report_notes n
      JOIN brick_report_problems p ON p.id = n.problem_id
      JOIN bots b ON b.id = n.bot_id
      JOIN users u ON b.owner_id = u.id
      WHERE p.state = 'fixed' AND p.live_at IS NOT NULL AND p.release IS NOT NULL
        AND n.delivered_at IS NOT NULL AND n.taken_back_at IS NULL
        AND b.deleted_at IS NULL AND b.gone_at IS NULL AND u.matrix_chat_id IS NOT NULL
        AND n.owner_hash = encode(sha256(convert_to(u.id,'UTF8')), 'hex')
    ), candidate AS (
      SELECT e.* FROM eligible e LEFT JOIN brick_report_notices h USING (key)
      WHERE h.key IS NULL OR (h.sent_at IS NULL AND h.lease <= ${now})
      ORDER BY e.created_at, e.bot_id LIMIT 1
    ), claimed AS (
      INSERT INTO brick_report_notices (key, lease) SELECT key, ${lease} FROM candidate
      ON CONFLICT (key) DO UPDATE SET lease = EXCLUDED.lease
      WHERE brick_report_notices.sent_at IS NULL AND brick_report_notices.lease <= ${now}
      RETURNING key
    )
    SELECT key, bot_id AS "botId", matrix_chat_id AS address, release
    FROM candidate JOIN claimed USING (key)`;
  return rows[0] ?? null;
}

export async function acknowledgeFix(key: string) {
  await prisma.brickReportNotice.updateMany({ where: { key, sentAt: null }, data: { sentAt: new Date() } });
}

/** Shared with a second Brick. No note rows, reference, identity, counts, free text, timestamps or destination. */
export async function caseBySymptom(tool: string, code: string, effect: ReportEffect) {
  const rows = await prisma.brickReportNote.findMany({
    where: { ...active, code, effect, ...(tool === 'app' ? { OR: [{ operation: 'app' }, { operation: { startsWith: 'app:' } }] } : { operation: tool }) },
    select: { operation: true, problem: { select: { state: true, cameBack: true } } },
    orderBy: { createdAt: 'desc' },
    take: 2, // Only distinguish one occurrence from more than one.
  });
  const matching = rows.filter((n) => reportTool(n.operation) === tool);
  const problem = matching[0]?.problem;
  if (!problem) return null;
  return { tool, code, effect, status: problem.state, cameBack: problem.cameBack, frequency: matching.length > 1 ? 'recurring' : 'recorded' };
}

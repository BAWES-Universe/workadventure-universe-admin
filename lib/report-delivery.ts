import { Prisma } from '@prisma/client';
import { prisma } from './db';
import { RECEIPT_WAIT_MS, publicAppName, type ReaderLang, type ReportEffect } from './brick-reports';
import { reportHeadline } from './report-words';
import { EVENT_KEY, REPORT_TOOLS, VERSION, reportTool, reasonsFor, versionAtLeast } from './report-codes';

const active = { takenBackAt: null, deliveredAt: { not: null } };
/** A fix stays live this long after the last poll from a release that has it. Each bot server polls every half minute. */
export const LIVE_HOLD_MS = 5 * 60 * 1000;
/** How often a poll renews that, so a live fix is not written on every one. */
const LIVE_RENEW_MS = 60 * 1000;

/** One observation per accepted reference. Receipt delivery, words and status can race without adding jobs.
 * The random event key remains stable over a lost response, independently of any receipt or grouping key. */
export async function claimDiagnostic(now: Date) {
  const eligible = {
    ...active, sentryEventId: null, eventKey: { not: null },
    OR: [{ eventLease: null }, { eventLease: { lte: now } }],
  };
  // Never offered first, then the longest since it was offered: ones a bot server has given up on go to the back and never
  // keep newer ones from being sent.
  const row = await prisma.brickReportNote.findFirst({
    where: eligible, orderBy: [{ eventLease: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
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

/**
 * The bot service says which release it is running; the notices that go are those of fixes that release has. The claim is for THAT release
 * only: a poll from an older release, or from one that says nothing, gets nothing. A fix no release that has it has polled for in LIVE_HOLD_MS
 * stops being marked live (a rollout that was reversed); while old and new bot servers run side by side it stays live. Nothing here issues a grant, starts a job or looks up a sender from the words of the report.
 */
export async function claimFixNotice(release: string | undefined, now: Date) {
  // A live release is named with its v (v1.44.5): anything else is not one, and gets no notice
  if (!release || !release.startsWith('v') || !VERSION.test(release)) return null;
  // The release that runs is the fix's, or a later one: a production that jumps from v1.44.3 to v1.44.5 still has the fix entered as v1.44.4.
  // Decided once for each release a fix names, not fix by fix, so every waiting fix is covered on every poll however many there are.
  const named = await prisma.brickReportProblem.groupBy({ by: ['release'], where: { state: 'fixed', release: { not: null } } });
  const held = named.map((one) => one.release as string).filter((fix) => VERSION.test(fix) && versionAtLeast(release, fix));
  // `liveAt` is when a release that has the fix last said so
  await prisma.brickReportProblem.updateMany({
    where: { state: 'fixed', release: { in: held }, OR: [{ liveAt: null }, { liveAt: { lt: new Date(now.getTime() - LIVE_RENEW_MS) } }] },
    data: { liveAt: now },
  });
  // Not said for a while, and the release asking now does not have it: it was rolled back
  await prisma.brickReportProblem.updateMany({
    where: { state: 'fixed', release: { not: null, notIn: held }, liveAt: { lt: new Date(now.getTime() - LIVE_HOLD_MS) } },
    data: { liveAt: null },
  });
  if (held.length === 0) return null;
  // Recheck withdrawal, deletion, ownership and live status as part of the claim itself, for the fixes THIS release has.
  // The owner can have several Bricks, but only one transaction per problem and release.
  const lease = new Date(now.getTime() + RECEIPT_WAIT_MS);
  // `idea` picks the words: an idea that was built is not a problem that was fixed
  const rows = await prisma.$queryRaw<Array<{ key: string; botId: string; address: string; release: string; idea: boolean; problemId: string; lang: ReaderLang | null }>>`
    WITH eligible AS (
      SELECT n.created_at, n.bot_id, n.owner_hash, p.id AS problem_id, u.matrix_chat_id, p.release, p.kind = 'idea' AS idea,
             encode(sha256(convert_to(p.id || '|' || p.release || '|' || u.id,'UTF8')), 'hex') AS key
      FROM brick_report_notes n
      JOIN brick_report_problems p ON p.id = n.problem_id
      JOIN bots b ON b.id = n.bot_id
      JOIN users u ON b.owner_id = u.id
      WHERE p.state = 'fixed' AND p.live_at IS NOT NULL AND p.release = ANY(${held}::text[])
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
    SELECT key, bot_id AS "botId", matrix_chat_id AS address, release, idea, problem_id AS "problemId",
           (SELECT o.context->>'lang' FROM brick_report_notes o
            WHERE o.owner_hash = candidate.owner_hash AND o.taken_back_at IS NULL AND o.context->>'lang' IN ('ar', 'en')
            ORDER BY o.created_at DESC LIMIT 1) AS lang
    FROM candidate JOIN claimed USING (key)`;
  if (!rows[0]) return claimSuggestionNotice(held, lease, now);
  const { problemId, lang, ...notice } = rows[0];
  const title = notice.idea ? undefined : await noticeTitle(problemId);
  return { ...notice, ...(lang ? { lang } : {}), ...(title ? { title } : {}) };
}

/**
 * The problem's name for its fix notice, from our own fixed words only (never a chat's or a report's). None for an earlier report with no
 * reason code, for "the person was unhappy", or for an App with no public name: the notice then says "A problem you reported".
 */
async function noticeTitle(problemId: string): Promise<{ en: string; ar: string } | undefined> {
  try {
    const problem = await prisma.brickReportProblem.findUnique({ where: { id: problemId }, select: { code: true, failure: true, operation: true, area: true } });
    if (!problem?.code || problem.failure === 'corrected' || !reasonsFor(problem.operation, problem.failure).includes(problem.code)) return undefined;
    const tool = reportTool(problem.operation);
    const appName = await publicAppName(problem.operation);
    if (tool === 'app' && !appName) return undefined;
    const words = { code: problem.code, tool, failure: problem.failure, area: problem.area, appName };
    return { en: reportHeadline(words), ar: reportHeadline(words, true) };
  } catch {
    return undefined;
  }
}

/**
 * The one message a sender hears when their suggestion is live: only to whoever ticked "Remember this as mine", in their chat with the
 * Brick that passed it on. The same lease and sent mark as an owner's notice, under a key with no release in it, so it is said once.
 */
async function claimSuggestionNotice(held: string[], lease: Date, now: Date) {
  const rows = await prisma.$queryRaw<Array<{ key: string; botId: string; address: string; release: string; title: string; nowWords: string | null; tryLink: string | null }>>`
    WITH eligible AS (
      SELECT n.created_at, n.bot_id, u.matrix_chat_id, p.release, p.title, p.now_words, p.try_link,
             -- no release in it: a suggestion moved back and Fixed again in a later release is not said a second time
             encode(sha256(convert_to('suggestion|' || p.id || '|' || u.id,'UTF8')), 'hex') AS key
      FROM brick_report_notes n
      JOIN brick_report_problems p ON p.id = n.problem_id
      JOIN bots b ON b.id = n.bot_id
      JOIN users u ON u.uuid = n.suggester
      WHERE p.state = 'fixed' AND p.live_at IS NOT NULL AND p.release = ANY(${held}::text[])
        AND n.delivered_at IS NOT NULL AND n.taken_back_at IS NULL
        AND b.deleted_at IS NULL AND b.gone_at IS NULL AND u.matrix_chat_id IS NOT NULL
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
    SELECT key, bot_id AS "botId", matrix_chat_id AS address, release, title, now_words AS "nowWords", try_link AS "tryLink"
    FROM candidate JOIN claimed USING (key)`;
  const row = rows[0];
  if (!row) return null;
  const { key, botId, address, release, title, nowWords, tryLink } = row;
  return { key, botId, address, release, idea: true, suggestion: { title, now: nowWords ?? '', link: tryLink ?? '' } };
}

export async function acknowledgeFix(key: string) {
  await prisma.brickReportNotice.updateMany({ where: { key, sentAt: null }, data: { sentAt: new Date() } });
}

/** The stored operations that read as this tool: the same rule as intake and the diagnostic (reportTool), so a tool nobody listed is found as "other". */
function stored(tool: string): Prisma.BrickReportNoteWhereInput {
  const listed = REPORT_TOOLS.filter((one) => one !== 'other');
  if (tool === 'app') return { OR: [{ operation: 'app' }, { operation: { startsWith: 'app:' } }] };
  if (tool === 'other') return { operation: { notIn: listed }, NOT: { operation: { startsWith: 'app:' } } };
  return { operation: tool };
}

/** Shared with a second Brick. No note rows, reference, identity, counts, free text, timestamps or destination. */
export async function caseBySymptom(tool: string, code: string, effect: ReportEffect) {
  const rows = await prisma.brickReportNote.findMany({
    where: { ...active, code, effect, ...stored(tool) },
    select: { operation: true, problem: { select: { state: true, cameBack: true } } },
    orderBy: { createdAt: 'desc' },
    take: 2, // Only distinguish one occurrence from more than one.
  });
  const matching = rows.filter((n) => reportTool(n.operation) === tool);
  const problem = matching[0]?.problem;
  if (!problem) return null;
  return { tool, code, effect, status: problem.state, cameBack: problem.cameBack, frequency: matching.length > 1 ? 'recurring' : 'recorded' };
}

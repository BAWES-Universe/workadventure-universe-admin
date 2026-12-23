/**
 * The Issues page (Admin > Issues, super admins only): everything that failed or was reported, grouped by cause, from records Orbit already
 * keeps. Each source says which record it reads. Nothing a person typed becomes a title or a cause: errors are mapped to fixed codes, and
 * names are read for limit issues only. A player report shows its comment, which was written to the admins.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { reportInbox } from '@/lib/brick-reports';
import { reportHeadline, reportSentence } from '@/lib/report-words';
import { AI_FAILURE_REASONS } from '@/lib/ai-failure';
import { OURS_REASONS, PERSON_REASONS, RELAY_REACHED, UNRESOLVED_REASONS } from '@/lib/computer-faults';
import { getAppUseReport } from '@/lib/app-use-report';
import { namesOf } from '@/lib/provider-apps/resolve';
import { isAppKey } from '@/lib/provider-apps/key';
import { getCodeJobPause } from '@/lib/workbench/state';
import { issueDraft } from '@/lib/issue-words';
import { backupCards } from '@/lib/backup-view';
import { JOB_SLOTS, spendBlockedKey } from '@/lib/decisions/types';
import { VOICE_CAUSES } from '@/lib/decisions/voice';
import { reportFailure } from '@/lib/report-failure';
import { leavesByItself, type Issue, type IssueDetail, type IssueEffect, type IssueList, type IssueSource, type IssueState, type IssueTab } from '@/lib/issue-types';

const DAY = 24 * 60 * 60 * 1000;
/** How far back the records are read. An open player report is shown however old it is. */
const DAYS = 30;
const EACH = 50;
const since = (now: Date) => new Date(now.getTime() - DAYS * DAY);

interface Group {
  source: Exclude<IssueSource, 'brick'>;
  code: string;
  /** Splits one cause into separate issues (an AI provider, a room). */
  scope: string;
  effect: IssueEffect;
  times: number;
  people: number | null;
  bricks: number | null;
  pages?: number;
  /** A stopped decision model, as it is named on the Decision models screen. */
  model?: string;
  lastAt: Date;
  place?: string;
  quote?: string;
  backup?: Issue['backup'];
  /** Player reports: whether any is still to be handled, and where that is done. */
  open?: boolean;
  worldId?: string;
}

type Counted = { code: string; scope: string; times: number; people: number; bricks: number; last_at: Date };

const keyOf = (group: Pick<Group, 'source' | 'code' | 'scope'>) => `${group.source}.${group.code}${group.scope ? `.${group.scope}` : ''}`;

const grouped = (rows: Counted[], source: Group['source'], effect: IssueEffect): Group[] =>
  rows.map((row) => ({ source, effect, code: row.code, scope: row.scope, times: row.times, people: row.people, bricks: row.bricks, lastAt: row.last_at }));

// --- limits: limit_stops ------------------------------------------------------------------------------------------------------------

const firstDay = (now: Date) => since(now).toISOString().slice(0, 10);

async function limitGroups(now: Date): Promise<Group[]> {
  const rows = await prisma.$queryRaw<Counted[]>`
    SELECT "product" || '_limit_' || "reason" AS code, '' AS scope, SUM("times")::int AS times,
      COUNT(DISTINCT NULLIF("person_id", ''))::int AS people, COUNT(DISTINCT NULLIF("bot_id", ''))::int AS bricks, MAX("last_at") AS last_at
    FROM "limit_stops" WHERE "day" >= ${firstDay(now)}::date GROUP BY 1`;
  return grouped(rows, 'limit', 'stopped');
}

// --- computer jobs: computer_jobs that did not finish, with the last fault the relay saw (computer_job_faults), and those a limit or a
// full budget is holding now. A job the person stopped or paused, one whose Brick was turned off or deleted, and one waiting only for its
// turn or for a busy computer are not listed --------------------------------------------------------------------------------------------

const FAULT_CODES = [...OURS_REASONS, ...PERSON_REASONS, ...UNRESOLVED_REASONS];

/** A fault counts only while no later AI call of the job worked: one it got over is not why it failed. */
const computerJobs = (now: Date) => Prisma.sql`
  FROM (
    SELECT j."id", j."person_id", j."bot_id", j."ended_at" AS happened_at,
      CASE WHEN j."ended_by" IN ('pool', 'allowance', 'unanswered', 'rule') THEN j."ended_by"
        WHEN f."reason" = 'pool_busy' THEN 'pool'
        WHEN f."reason" IN (${Prisma.join(FAULT_CODES)}) THEN f."reason" ELSE 'unknown' END AS code
    FROM "computer_jobs" j
    LEFT JOIN LATERAL (
      SELECT last."reason" FROM "computer_job_faults" last
      WHERE last."job_id" = j."id" AND last."kind" <> 'answered' AND NOT EXISTS (
        SELECT 1 FROM "computer_job_faults" worked
        WHERE worked."job_id" = j."id" AND worked."kind" = 'answered' AND worked."reason" <> ${RELAY_REACHED} AND worked."at" > last."at")
      ORDER BY last."at" DESC LIMIT 1
    ) f ON TRUE
    WHERE j."ended_at" >= ${since(now)}
      AND (j."ended_by" IN ('pool', 'allowance', 'unanswered', 'rule', 'error') OR (j."status" = 'failed' AND j."ended_by" IS NULL))
    UNION ALL
    SELECT "id", "person_id", "bot_id", COALESCE("paused_at", "last_tried_at", "created_at"), 'paused_' || "paused_why"
    FROM "computer_jobs" WHERE "status" = 'queued' AND "queued_for" = 'paused' AND "paused_why" IN ('allowance', 'rule')
    UNION ALL
    SELECT "id", "person_id", "bot_id", COALESCE("last_tried_at", "created_at"), 'waiting_' || "queued_for"
    FROM "computer_jobs" WHERE "status" = 'queued' AND "queued_for" IN ('pool', 'allowance')
  ) jobs`;

async function computerGroups(now: Date): Promise<Group[]> {
  const rows = await prisma.$queryRaw<Counted[]>(Prisma.sql`
    SELECT code, '' AS scope, COUNT(*)::int AS times, COUNT(DISTINCT "person_id")::int AS people, COUNT(DISTINCT "bot_id")::int AS bricks,
      MAX(happened_at) AS last_at ${computerJobs(now)} GROUP BY code`);
  return grouped(rows, 'computer', 'stopped');
}

// --- AI replies: bots_ai_usage rows marked as failed --------------------------------------------------------------------------------

/** A failed reply, or a counted one whose follow-up call failed: that one has a cause and no error flag. */
const AI_FAILED = Prisma.sql`("error" OR "error_reason" IS NOT NULL)`;

const AI_CODE = Prisma.sql`CASE WHEN "error_reason" IS NULL THEN 'unsaved' WHEN "error_reason" IN (${Prisma.join([...AI_FAILURE_REASONS])}) THEN "error_reason" ELSE 'other' END`;

/** One card for each cause on Universe's own providers, and one for each cause on people's own keys. */
const AI_SCOPE = Prisma.sql`CASE WHEN "key_owner_id" IS NULL THEN 'universe' ELSE 'own' END`;

async function aiGroups(now: Date): Promise<Group[]> {
  const rows = await prisma.$queryRaw<Counted[]>(Prisma.sql`
    SELECT ${AI_CODE} AS code, ${AI_SCOPE} AS scope, COUNT(*)::int AS times, COUNT(DISTINCT "talked_user_id")::int AS people,
      COUNT(DISTINCT "bot_id")::int AS bricks, MAX("timestamp") AS last_at
    FROM "bots_ai_usage" WHERE ${AI_FAILED} AND "timestamp" >= ${since(now)} GROUP BY 1, 2`);
  return grouped(rows, 'ai', 'stopped');
}

// --- replies turned away at a reply limit: bot_reply_limit_hits ---------------------------------------------------------------------

async function replyGroups(now: Date): Promise<Group[]> {
  const rows = await prisma.$queryRaw<Counted[]>`
    SELECT "kind" AS code, '' AS scope, COUNT(*)::int AS times, COUNT(DISTINCT "talked_user_id")::int AS people,
      COUNT(DISTINCT "bot_id")::int AS bricks, MAX("created_at") AS last_at
    FROM "bot_reply_limit_hits" WHERE "created_at" >= ${since(now)} GROUP BY "kind"`;
  return grouped(rows, 'replies', 'stopped');
}

// --- goals, tasks and checks: brick_item_runs ---------------------------------------------------------------------------------------

const NOT_TAKEN = 'It was not taken up in time';
const NO_ROOM = 'There was no room in the usage for goals and tasks';
const RUNS_USED = 'The runs a day were used up';
/** A run that was asked for and dropped is listed only for these: the rest were changed or switched off by the person. */
const DROPPED = [NOT_TAKEN, NO_ROOM, RUNS_USED];

/**
 * The fixed sentences the bot server and Orbit write on a failed run, and the code each stands for. Any other text is what the model said
 * it could not do, which can quote the person: it is counted as `could_not` and never shown.
 */
export const RUN_ERRORS: Record<string, string> = {
  'This Brick has no AI set up to think with': 'no_ai',
  'The AI this Brick thinks with would not let it in, so the check could not run': 'key_turned_down',
  'The AI this Brick thinks with turned this check down': 'ask_turned_down',
  'The check did not end with a result.': 'no_result',
  "I couldn't check everything this time.": 'incomplete',
  'Brick could not find its chat with the person to say it in': 'no_chat',
  'The person may not message this Brick now': 'not_allowed',
  'It did not finish in time': 'timed_out',
  [NOT_TAKEN]: 'not_taken',
  [NO_ROOM]: 'no_room',
  [RUNS_USED]: 'daily_runs',
  'It did not work': 'unsaved',
};

const RUN_CODE = Prisma.sql`CASE r."error" ${Prisma.join(
  Object.entries(RUN_ERRORS).map(([text, code]) => Prisma.sql`WHEN ${text} THEN ${code}`),
  ' ',
)} ELSE 'could_not' END`;

const failedRuns = (now: Date) => Prisma.sql`
  FROM "brick_item_runs" r JOIN "brick_items" i ON i."id" = r."item_id"
  WHERE (r."state" = 'failed' OR (r."state" = 'dropped' AND r."error" IN (${Prisma.join(DROPPED)}))) AND r."finished_at" >= ${since(now)}`;

async function checkGroups(now: Date): Promise<Group[]> {
  const rows = await prisma.$queryRaw<Counted[]>(Prisma.sql`
    SELECT ${RUN_CODE} AS code, '' AS scope, COUNT(*)::int AS times, COUNT(DISTINCT i."owner_id")::int AS people,
      COUNT(DISTINCT i."bot_id")::int AS bricks, MAX(r."finished_at") AS last_at ${failedRuns(now)} GROUP BY 1`);
  return grouped(rows, 'check', 'unfinished');
}

// --- code jobs stopped for everyone: the saved pause (lib/workbench/state.ts). It stays until a super admin turns them back on ------------

async function codeJobGroups(now: Date): Promise<Group[]> {
  const pause = await getCodeJobPause();
  // A pause that could not be read holds new jobs back, but nothing says they were stopped
  if (!pause.paused || pause.reason === 'unreadable') return [];
  const code = pause.reason === 'provider_ran_tools' ? pause.reason : 'manual';
  return [{ source: 'codejobs', code, scope: '', effect: 'stopped', times: 1, people: null, bricks: null, lastAt: pause.at ? new Date(pause.at) : now }];
}

// --- players reported in a room: reports ----------------------------------------------------------------------------------------------

const REPORT_FIELDS = { worldId: true, roomId: true, reporterUuid: true, comment: true, status: true, createdAt: true, room: { select: { name: true } }, world: { select: { name: true } } } as const;

async function playerGroups(now: Date): Promise<Group[]> {
  // Every report still to be handled comes first, so the handled ones of a busy month never push one out and the words shown are an open one's
  const [open, handled] = await Promise.all([
    prisma.report.findMany({ where: { status: 'open' }, orderBy: { createdAt: 'desc' }, take: 5_000, select: REPORT_FIELDS }),
    prisma.report.findMany({ where: { status: { not: 'open' }, createdAt: { gte: since(now) } }, orderBy: { createdAt: 'desc' }, take: 500, select: REPORT_FIELDS }),
  ]);
  const rows = [...open, ...handled];
  const places = new Map<string, Group>();
  const reporters = new Map<string, Set<string>>();
  for (const row of rows) {
    const scope = row.roomId ?? row.worldId;
    let group = places.get(scope);
    if (!group) {
      const quote = row.comment.trim().replace(/\s+/g, ' ');
      group = {
        source: 'player',
        code: 'reported',
        scope,
        effect: 'reported',
        times: 0,
        people: 0,
        bricks: null,
        lastAt: row.createdAt,
        place: row.room?.name ?? row.world.name,
        quote: quote.length > 140 ? `${quote.slice(0, 139)}…` : quote,
        open: false,
        worldId: row.worldId,
      };
      places.set(scope, group);
      reporters.set(scope, new Set());
    }
    group.times += 1;
    if (row.createdAt > group.lastAt) group.lastAt = row.createdAt;
    group.people = reporters.get(scope)!.add(row.reporterUuid).size;
    group.open ||= row.status === 'open';
  }
  return [...places.values()];
}

// --- together ----------------------------------------------------------------------------------------------------------------------

// --- backups: what the backup job last reported (app_settings). Gone from the page once a backup works again -------------------------

async function backupGroups(now: Date): Promise<Group[]> {
  return (await backupCards(now)).flatMap((card): Group[] => {
    // A held one that was accepted needs nothing more from anyone
    if (card.state === 'ok' || !card.problem || (card.state === 'held' && card.accepted)) return [];
    // A failed one last happened when it last ran; a late one has had nothing since its last good backup
    const at = card.state === 'failed' ? card.lastTryAt : (card.lastGoodAt ?? card.lastTryAt);
    const backup = { source: card.source, problem: card.problem, goodAt: card.lastGoodAt };
    return [{ source: 'backup', code: card.state, scope: card.source, effect: 'unfinished', times: 1, people: null, bricks: null, lastAt: at ? new Date(at) : now, backup }];
  });
}

// --- community page checks (Decision models): the tries decision_logs saved as failed, failed jobs with no saved try, a model stopped
// for charging too much, and pages the monthly amount is holding back. Codes and counts only: never a page, its title or a company's words

/** The codes a failed try is saved with, by the cause each stands for. Any other code is `other`. */
export const PAGE_CAUSES: Record<string, string[]> = {
  key_refused: ['provider_http_401', 'provider_http_403'],
  no_money: ['provider_http_402'],
  busy: ['provider_http_429'],
  no_answer: ['timeout', 'network_error', 'unavailable', 'transient'],
  unreadable: ['bad_schema', 'invalid_result'],
  wrong_model: ['route_mismatch'],
  charged_more: ['charge_outside_ceiling'],
  no_pictures: ['missing_image', 'invalid_image', 'no_image_support', 'partial_coverage', 'coverage_incomplete'],
  changed: ['route_changed', 'provider_unavailable'],
  inside: ['gate_unavailable', 'gate_timeout', 'commit_failed', 'engine_error', 'route_unavailable', 'no_adapter', 'probe_not_reserved'],
};

/** The causes another model, key or price can put right. The others get no button. */
const PAGE_FIXABLE = ['key_refused', 'no_money', 'busy', 'company_error', 'turned_down', 'no_answer', 'unreadable', 'wrong_model', 'charged_more', 'no_pictures'];

/**
 * Why the engine can hold a check back before any call (SpendRefusal). These are not failed tries: they are the waiting card. A model
 * stopped for overcharging has its own card, so it has no cause here.
 */
const HELD_BACK: Record<string, string> = {
  spending_limit_required: 'month_empty',
  spending_limit_reached: 'month_used',
  unknown_ceiling: 'no_price',
  spending_unavailable: 'amount_unread',
};
const NOT_TRIES = [...Object.keys(HELD_BACK), 'overcharged'];
/** The engine writes the reason again at least every ten minutes while checks are held back. */
const HELD_FRESH = 30 * 60_000;

const PAGE_CODE = Prisma.sql`CASE ${Prisma.join(
  Object.entries(PAGE_CAUSES).map(([code, saved]) => Prisma.sql`WHEN d."saved" IN (${Prisma.join(saved)}) THEN ${code}`),
  ' ',
)} WHEN d."saved" LIKE 'provider_http_5%' THEN 'company_error' WHEN d."saved" LIKE 'provider_http_%' THEN 'turned_down' ELSE 'other' END`;

/** A check that only watched is not listed, nor one that got over its failure: nothing waits on either. */
const pageTries = (now: Date) => Prisma.sql`
  FROM (
    SELECT d."subject_ref", d."slot", d."created_at" AS happened_at, ${PAGE_CODE} AS code
    FROM (SELECT "job_id", "subject_ref", "slot", "created_at", COALESCE("error_code", "reason_code") AS saved FROM "decision_logs"
      WHERE "slot" IN (${Prisma.join([...JOB_SLOTS])}) AND "mode" = 'live' AND "verdict" = 'wait' AND "created_at" >= ${since(now)}) d
    WHERE d."saved" NOT IN (${Prisma.join(NOT_TRIES)}) AND NOT EXISTS (SELECT 1 FROM "decision_jobs" done WHERE done."id" = d."job_id" AND done."status" = 'done')
    UNION ALL
    SELECT j."subject_ref", j."slot", j."updated_at", 'unsaved' FROM "decision_jobs" j
    WHERE j."slot" IN (${Prisma.join([...JOB_SLOTS])}) AND j."mode" = 'live' AND j."status" = 'failed' AND j."updated_at" >= ${since(now)}
      AND (j."verdict" IS NULL OR j."verdict" = 'null'::jsonb)
      AND NOT EXISTS (SELECT 1 FROM "decision_logs" l WHERE l."job_id" = j."id" AND l."verdict" = 'wait')
    UNION ALL
    -- An answer that could not be handed on keeps its verdict on a job that is not done. The log holds only the verdict
    SELECT j."subject_ref", j."slot", j."updated_at", 'inside' FROM "decision_jobs" j
    WHERE j."slot" IN (${Prisma.join([...JOB_SLOTS])}) AND j."mode" = 'live' AND j."status" IN ('queued', 'failed') AND j."updated_at" >= ${since(now)}
      AND j."verdict" IS NOT NULL AND j."verdict" <> 'null'::jsonb
  ) t`;

/** Whose page each row is about: the maker of the artifact or shared Brick, or the owner of the collection. Only ever counted. */
const PAGE_OWNERS = Prisma.sql`
  LEFT JOIN "discover_listings" s ON t."subject_ref" LIKE 'l:%' AND s."id" = substr(t."subject_ref", 3)
  LEFT JOIN "discover_items" i ON i."id" = s."item_id"
  LEFT JOIN "artifacts" a ON a."id" = i."artifact_id"
  LEFT JOIN "brick_templates" b ON b."id" = i."brick_template_id"
  LEFT JOIN "discover_collections" c ON t."subject_ref" LIKE 'c:%' AND c."id" = substr(t."subject_ref", 3)`;

const PAGE_COUNTS = Prisma.sql`COUNT(DISTINCT COALESCE(a."owner_id", b."maker_id", c."owner_id"))::int AS people, COUNT(DISTINCT t."subject_ref")::int AS pages`;

type PageCounted = { code: string; times: number; people: number; pages: number; last_at: Date | null };

async function waitingPages(now: Date): Promise<Group[]> {
  const notes = await prisma.appSetting.findMany({ where: { key: { in: JOB_SLOTS.map(spendBlockedKey) } } });
  const held = new Map<string, { slots: string[]; at: Date }>();
  for (const slot of JOB_SLOTS) {
    const value = notes.find((note) => note.key === spendBlockedKey(slot))?.value as { reason?: unknown; at?: unknown } | undefined;
    const code = typeof value?.reason === 'string' ? HELD_BACK[value.reason] : undefined;
    const at = new Date(typeof value?.at === 'string' ? value.at : 0);
    if (!code || !(now.getTime() - at.getTime() < HELD_FRESH)) continue;
    const one = held.get(code) ?? { slots: [], at };
    one.slots.push(slot);
    if (at > one.at) one.at = at;
    held.set(code, one);
  }
  const groups: Group[] = [];
  for (const [code, { slots, at }] of held) {
    // Only pages that still wait: one withdrawn or listed since is not
    const [row] = await prisma.$queryRaw<PageCounted[]>(Prisma.sql`
      SELECT ${code} AS code, COUNT(*)::int AS times, ${PAGE_COUNTS}, NULL::timestamp AS last_at
      FROM (SELECT "subject_ref" FROM "decision_jobs" WHERE "slot" IN (${Prisma.join(slots)}) AND "mode" = 'live' AND "status" = 'queued') t ${PAGE_OWNERS}
      WHERE s."state" = 'checking' OR c."state" = 'checking'`);
    if (row?.pages) groups.push({ source: 'pages', code, scope: '', effect: 'stopped', times: row.pages, people: row.people, bricks: null, pages: row.pages, lastAt: at });
  }
  return groups;
}

/** A model that charged more than its own price allows. One that a check uses now stays until another is chosen. */
async function stoppedModels(): Promise<Group[]> {
  const stopped = await prisma.decisionConnection.findMany({ where: { overchargedAt: { not: null } }, select: { id: true, name: true, overchargedAt: true } });
  if (stopped.length === 0) return [];
  const slots = await prisma.decisionSlot.findMany({ where: { liveRevisionId: { not: null } }, select: { liveRevisionId: true } });
  const used = await prisma.decisionRevision.findMany({ where: { id: { in: slots.map((slot) => slot.liveRevisionId!) } }, select: { providerId: true, fallback: true } });
  const inUse = new Set(used.flatMap((one) => [one.providerId, (one.fallback as { providerId?: string } | null)?.providerId]));
  return stopped.map((one) => ({
    source: 'pages',
    code: inUse.has(one.id) ? 'model_stopped_in_use' : 'model_stopped',
    scope: one.id,
    effect: 'stopped',
    times: 1,
    people: null,
    bricks: null,
    model: one.name,
    lastAt: one.overchargedAt!,
  }));
}

async function pageGroups(now: Date): Promise<Group[]> {
  const [rows, stopped, waiting] = await Promise.all([
    prisma.$queryRaw<PageCounted[]>(Prisma.sql`
      SELECT t.code, COUNT(*)::int AS times, ${PAGE_COUNTS}, MAX(t.happened_at) AS last_at ${pageTries(now)} ${PAGE_OWNERS} GROUP BY t.code`),
    stoppedModels(),
    waitingPages(now),
  ]);
  return [
    ...rows.map((row): Group => ({ source: 'pages', code: row.code, scope: '', effect: 'unfinished', times: row.times, people: row.people, bricks: null, pages: row.pages, lastAt: row.last_at ?? now })),
    ...stopped,
    ...waiting,
  ];
}

// --- voice checks: voice_decision_logs rows that could not decide. A route that is not set up, or changed mid-check, is not a failure ----

/** The causes the log names (lib/decisions/voice.ts). `unavailable` and `limit` are rows that saved no more than that. */
const VOICE_LOGGED: string[] = [...VOICE_CAUSES, 'timeout', 'invalid_result', 'uncalibrated', 'unavailable', 'limit'];

const voiceWhere = (now: Date) => ({ outcome: 'review', createdAt: { gte: since(now) } });

async function voiceGroups(now: Date): Promise<Group[]> {
  const rows = await prisma.voiceDecisionLog.groupBy({ by: ['reason'], where: { ...voiceWhere(now), reason: { in: VOICE_LOGGED } }, _count: { _all: true }, _max: { createdAt: true } });
  return rows.map((row) => ({ source: 'voice', code: row.reason, scope: '', effect: 'unfinished', times: row._count._all, people: null, bricks: null, lastAt: row._max.createdAt ?? now }));
}

const SOURCES: Record<Group['source'], (now: Date) => Promise<Group[]>> = {
  backup: backupGroups,
  limit: limitGroups,
  computer: computerGroups,
  ai: aiGroups,
  replies: replyGroups,
  check: checkGroups,
  codejobs: codeJobGroups,
  pages: pageGroups,
  voice: voiceGroups,
  player: playerGroups,
};

type Case = { key: string; state: string; issue: string | null; stateAt: Date };

/** Where an issue stands: New unless a person moved it; a fixed one that happens again is New again. */
function issueOf(group: Group, moved: Case | undefined): Issue {
  let state: IssueState = (moved?.state as IssueState | undefined) ?? 'new';
  const cameBack = state === 'fixed' && !!moved && group.lastAt > moved.stateAt;
  if (cameBack) state = 'new';
  // A player report is handled on the world's Safety page, so its state is read from the reports
  if (group.source === 'player') state = group.open ? 'new' : 'fixed';
  // Code jobs that are stopped, a failing backup and pages held by the monthly amount leave the page when that is put right
  if (leavesByItself(group)) state = 'new';
  const key = keyOf(group);
  return {
    key,
    source: group.source,
    effect: group.effect,
    code: group.code,
    times: group.times,
    people: group.people,
    bricks: group.bricks,
    pages: group.pages,
    lastAt: group.lastAt.toISOString(),
    state,
    cameBack,
    issue: moved?.issue ?? null,
    href: `/admin/issues/${encodeURIComponent(key)}`,
    place: group.place,
    quote: group.quote,
    ownKey: group.source === 'ai' ? group.scope === 'own' : undefined,
    backup: group.backup,
  };
}

const tabOf = (state: IssueState): IssueTab => (state === 'not_a_problem' ? 'fixed' : state);

/** One tab of the page: what stopped work first, then the most recent. */
export async function listIssues(tab: IssueTab, now: Date = new Date()): Promise<IssueList> {
  const [sources, cases, brick] = await Promise.all([
    Promise.all(Object.values(SOURCES).map((load) => load(now))),
    prisma.issueCase.findMany(),
    reportInbox(tab, now),
  ]);
  const moved = new Map(cases.map((one) => [one.key, one]));
  const all = sources.flat().map((group) => issueOf(group, moved.get(keyOf(group))));
  const counts = { ...brick.counts };
  for (const issue of all) counts[tabOf(issue.state)] += 1;
  const reports: Issue[] = brick.problems.map((problem) => {
    const words = { code: problem.code ?? '', tool: problem.operation, failure: problem.failure, area: problem.area, appName: problem.appName };
    return {
      key: `brick.${problem.id}`,
      source: 'brick',
      effect: problem.stoppedWork ? 'stopped' : 'reported',
      code: problem.code ?? problem.failure,
      times: problem.times,
      people: null,
      bricks: problem.bricks,
      lastAt: problem.lastSeenAt,
      state: problem.state,
      cameBack: problem.cameBack,
      issue: problem.issue,
      href: `/admin/brick-reports/${problem.id}`,
      headline: problem.code ? reportHeadline(words) : problem.title,
      sentence: problem.code ? reportSentence(words) : 'An earlier report, from before causes were saved.',
      headlineAr: problem.code ? reportHeadline(words, true) : problem.title,
      sentenceAr: problem.code ? reportSentence(words, true) : 'بلاغ سابق، من قبل حفظ الأسباب.',
    };
  });
  const issues = [...all.filter((issue) => tabOf(issue.state) === tab), ...reports].sort(
    (a, b) => Number(b.effect === 'stopped') - Number(a.effect === 'stopped') || b.lastAt.localeCompare(a.lastAt),
  );
  return { state: tab, counts, issues };
}

/** The group a key names, or null when nothing of it is left in the records. Brick reports have their own page (lib/brick-reports.ts). */
async function groupOf(key: string, now: Date): Promise<Group | null> {
  const source = key.slice(0, key.indexOf('.')) as Group['source'];
  if (!Object.prototype.hasOwnProperty.call(SOURCES, source)) return null;
  return (await SOURCES[source](now)).find((group) => keyOf(group) === key) ?? null;
}

/** The public names of connected Apps; one that can't be named is just "App". */
async function appNames(keys: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>([['github', 'GitHub']]);
  try {
    for (const entry of await prisma.appCatalogEntry.findMany({ where: { key: { in: keys } }, select: { key: true, name: true } })) names.set(entry.key, entry.name);
    const rest = keys.filter((key) => !names.has(key) && isAppKey(key));
    if (rest.length > 0) for (const [key, name] of await namesOf(rest)) names.set(key, name);
  } catch (error) {
    console.error('[Issues] Could not name the Apps');
    reportFailure('lib/issues', '[Issues] Could not name the Apps', error);
  }
  return names;
}

type Parts = Pick<IssueDetail, 'meter' | 'who' | 'each' | 'models' | 'fix' | 'resume'>;
const NOTHING: Parts = { meter: null, who: [], each: [], models: [], fix: null };
const LIMITS_PAGE = { href: '/admin/ai-providers#limits', kind: 'limit' as const };
const DECISIONS_PAGE = { href: '/admin/ai-providers#decision-models', kind: 'decisions' as const };
/** The causes a limit on that page decides: the computer budget and each person's share, and a check's steps, share and runs a day. */
const COMPUTER_LIMITED = ['pool', 'allowance', 'waiting_pool', 'waiting_allowance', 'paused_allowance'];
const CHECK_LIMITED = ['no_result', 'no_room', 'daily_runs'];

async function limitParts(group: Group, now: Date): Promise<Parts> {
  const [product, reason] = group.code.split('_limit_');
  const where = Prisma.sql`"product" = ${product} AND "reason" = ${reason} AND "day" >= ${firstDay(now)}::date`;
  const rows = await prisma.$queryRaw<{ item: string; times: number; last_at: Date }[]>(Prisma.sql`
    SELECT "item", "times", "last_at" FROM "limit_stops" WHERE ${where} ORDER BY "last_at" DESC LIMIT ${EACH}`);
  const stopped = await prisma.$queryRaw<{ person_id: string; bot_id: string; times: number }[]>(Prisma.sql`
    SELECT "person_id", "bot_id", SUM("times")::int AS times FROM "limit_stops" WHERE ${where} GROUP BY 1, 2 ORDER BY times DESC LIMIT ${EACH}`);
  const names = await appNames([...new Set(rows.map((row) => row.item).filter(Boolean))]);
  const users = await prisma.user.findMany({ where: { id: { in: stopped.map((row) => row.person_id) } }, select: { id: true, name: true } });
  const bots = await prisma.bot.findMany({ where: { id: { in: stopped.map((row) => row.bot_id) } }, select: { id: true, name: true } });
  const userName = new Map(users.map((user) => [user.id, user.name]));
  const botName = new Map(bots.map((bot) => [bot.id, bot.name]));

  // How full the Apps limit is now. The record of stops is still shown when the counts can't be read
  let meter: Parts['meter'] = null;
  if (product === 'apps' && reason !== 'not_set') {
    try {
      const use = await getAppUseReport(now);
      const mine = new Set(stopped.map((row) => row.person_id));
      const usedMicros = reason === 'month' ? use.everyone.usedMicros : Math.max(0, ...use.people.filter((person) => mine.has(person.id)).map((person) => person.usedMicros));
      const limitMicros = reason === 'month' ? use.everyone.limitMicros : use.memberLimitMicros;
      // A stop from last month says nothing about how full this month is
      if (limitMicros !== null && group.lastAt.getTime() >= new Date(use.month.start).getTime()) meter = { usedMicros, limitMicros, resetsAt: new Date(use.month.end).toISOString() };
    } catch (error) {
      console.error('[Issues] Could not read how full a limit is');
      reportFailure('lib/issues', '[Issues] Could not read how full a limit is', error);
    }
  }
  return {
    meter,
    who: stopped.map((row) => ({
      name: row.person_id ? userName.get(row.person_id) || (userName.has(row.person_id) ? 'Someone without a name' : 'A removed account') : 'Not known',
      times: row.times,
      brick: row.bot_id ? (botName.get(row.bot_id) ?? null) : null,
    })),
    each: rows.map((row) => ({ at: row.last_at.toISOString(), label: product === 'speech' ? 'Speech' : (names.get(row.item) ?? 'App'), times: row.times })),
    models: [],
    fix: LIMITS_PAGE,
  };
}

const once = (rows: { at: Date; label: string | null }[]): Parts['each'] => rows.map((row) => ({ at: row.at.toISOString(), label: row.label, times: 1 }));

async function partsOf(group: Group, now: Date): Promise<Parts> {
  if (group.source === 'limit') return limitParts(group, now);
  if (group.source === 'codejobs') return { ...NOTHING, resume: true };
  if (group.source === 'backup') return { ...NOTHING, fix: { href: '/admin/server', kind: 'server' } };
  if (group.source === 'pages') {
    if (group.model) return { ...NOTHING, models: [group.model], fix: DECISIONS_PAGE };
    if (leavesByItself(group)) return { ...NOTHING, fix: DECISIONS_PAGE };
    const rows = await prisma.$queryRaw<{ happened_at: Date; slot: string }[]>(Prisma.sql`
      SELECT t.happened_at, t."slot" ${pageTries(now)} WHERE t.code = ${group.code} ORDER BY t.happened_at DESC LIMIT ${EACH}`);
    return { ...NOTHING, each: once(rows.map((row) => ({ at: row.happened_at, label: row.slot }))), fix: PAGE_FIXABLE.includes(group.code) ? DECISIONS_PAGE : null };
  }
  if (group.source === 'voice') {
    const rows = await prisma.voiceDecisionLog.findMany({ where: { ...voiceWhere(now), reason: group.code }, orderBy: { createdAt: 'desc' }, take: EACH, select: { createdAt: true } });
    return { ...NOTHING, each: once(rows.map((row) => ({ at: row.createdAt, label: null }))), fix: DECISIONS_PAGE };
  }
  if (group.source === 'computer') {
    const rows = await prisma.$queryRaw<{ happened_at: Date }[]>(Prisma.sql`SELECT happened_at ${computerJobs(now)} WHERE code = ${group.code} ORDER BY happened_at DESC LIMIT ${EACH}`);
    return { ...NOTHING, each: once(rows.map((row) => ({ at: row.happened_at, label: null }))), fix: COMPUTER_LIMITED.includes(group.code) ? LIMITS_PAGE : null };
  }
  if (group.source === 'ai') {
    const rows = await prisma.$queryRaw<{ timestamp: Date; model: string | null; provider_id: string }[]>(Prisma.sql`
      SELECT "timestamp", "model", "provider_id" FROM "bots_ai_usage"
      WHERE ${AI_FAILED} AND "timestamp" >= ${since(now)} AND ${AI_SCOPE} = ${group.scope} AND ${AI_CODE} = ${group.code}
      ORDER BY "timestamp" DESC LIMIT ${EACH}`);
    const universe = group.scope === 'universe';
    // A server provider is named as the super admin named it. A personal key's name is its owner's words, so it is never read
    const providers = universe
      ? await prisma.botsAiProvider.findMany({ where: { providerId: { in: rows.map((row) => row.provider_id) }, ownerId: null }, select: { providerId: true, name: true } })
      : [];
    const providerName = new Map(providers.map((one) => [one.providerId, one.name]));
    const asked = (row: (typeof rows)[number]) => [providerName.get(row.provider_id), row.model].filter(Boolean).join(' · ') || null;
    return {
      ...NOTHING,
      each: once(rows.map((row) => ({ at: row.timestamp, label: asked(row) }))),
      models: [...new Set(rows.flatMap((row) => asked(row) ?? []))],
      // A person's own key is theirs to change; Universe's providers are changed here
      fix: universe ? { href: '/admin/ai-providers', kind: 'ai' } : null,
    };
  }
  if (group.source === 'replies') {
    const rows = await prisma.botReplyLimitHit.findMany({ where: { kind: group.code, createdAt: { gte: since(now) } }, orderBy: { createdAt: 'desc' }, take: EACH, select: { createdAt: true } });
    return { ...NOTHING, each: once(rows.map((row) => ({ at: row.createdAt, label: null }))), fix: group.code === 'bot' ? null : LIMITS_PAGE };
  }
  if (group.source === 'check') {
    const rows = await prisma.$queryRaw<{ finished_at: Date; kind: string }[]>(Prisma.sql`
      SELECT r."finished_at", i."kind" ${failedRuns(now)} AND ${RUN_CODE} = ${group.code} ORDER BY r."finished_at" DESC LIMIT ${EACH}`);
    return { ...NOTHING, each: once(rows.map((row) => ({ at: row.finished_at, label: row.kind }))), fix: CHECK_LIMITED.includes(group.code) ? LIMITS_PAGE : null };
  }
  const rows = await prisma.report.findMany({
    where: { AND: [{ OR: [{ roomId: group.scope }, { roomId: null, worldId: group.scope }] }, { OR: [{ status: 'open' }, { createdAt: { gte: since(now) } }] }] },
    orderBy: { createdAt: 'desc' },
    take: EACH,
    select: { createdAt: true, status: true },
  });
  return { ...NOTHING, each: once(rows.map((row) => ({ at: row.createdAt, label: row.status }))), fix: { href: `/admin/worlds/${group.worldId}/safety`, kind: 'safety' } };
}

export async function issueDetail(key: string, now: Date = new Date()): Promise<IssueDetail | null> {
  const group = await groupOf(key, now);
  if (!group) return null;
  const moved = await prisma.issueCase.findUnique({ where: { key } });
  const detail: IssueDetail = { ...issueOf(group, moved ?? undefined), ...(await partsOf(group, now)), draft: null };
  // No draft for a safety stop: what stopped it is not for a public issue
  if (group.source !== 'player' && !leavesByItself(group)) {
    const { title, body } = issueDraft(detail);
    detail.draft = { title, body };
  }
  return detail;
}

/**
 * Moves an issue to another tab. New forgets the move. False when there is nothing by that key to move; a player report, a stop of code
 * jobs, a failing backup and pages held by the monthly amount are not moved here.
 * `seenAt` is the last time the person saw it happen: one that happened after that, while the page was open, comes back.
 */
export async function moveIssue(key: string, state: IssueState, issue?: string, now: Date = new Date(), seenAt?: Date): Promise<boolean> {
  const group = await groupOf(key, now);
  if (!group || group.source === 'player' || leavesByItself(group)) return false;
  if (state === 'new') {
    await prisma.issueCase.deleteMany({ where: { key } });
    return true;
  }
  const stateAt = seenAt && seenAt < now ? seenAt : now;
  await prisma.issueCase.upsert({ where: { key }, create: { key, state, issue: issue ?? null, stateAt }, update: { state, stateAt, ...(issue ? { issue } : {}) } });
  return true;
}

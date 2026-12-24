import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { countedUsage, goalsStanding, NEVER_RAN, UNIVERSE_AI_RUN, type GoalsHold } from '@/lib/brick-items';
import { getBrickLimits, getUniverseAiReplyLimits } from '@/lib/bot-limits';
import { repliesPerWindowFor } from '@/lib/credit-replies';
import { runningExtra } from '@/lib/meter-grants';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';

/**
 * What a person's Usage page says about goals and tasks (universe-ux #71, step 1): how much of their share is used, what is waiting and
 * why, and one line for each run of this window. Reading only: nothing here changes a limit, a count, a run or a window.
 */

const DAY = 24 * 60 * 60 * 1000;
/** More than a page shows; a person has a handful waiting, and one window holds no more runs than the runs a day. */
const LISTED = 50;

export interface WaitingItem {
  itemId: string;
  brickId: string;
  brickName: string;
  /** reminders never wait; schedule, watch or goal */
  kind: string;
  /** The person's own words for the task, shown to them only when they ask to see it. */
  words: string;
  reason: GoalsHold | 'daily_runs';
  eligibleAt: string | null;
}

export interface GoalRun {
  id: string;
  brickId: string;
  brickName: string;
  kind: string;
  /** When it was handed out. */
  at: string;
  /** Asked for with Run now rather than on its schedule. */
  manual: boolean;
  running: boolean;
  /** The AI steps of this run counted in this window. */
  steps: number;
}

export interface GoalUsage {
  state: 'ok' | GoalsHold | 'no_limit';
  /** The replies of a window the share is worked out of, the percent goals and tasks may use, and the steps that comes to. */
  total: number;
  percent: number;
  share: number;
  /** Counted in the running window: chat replies, steps of goals and tasks, and places runs still hold. */
  split: { chat: number; tasks: number; inFlight: number };
  resumesAt: string | null;
  windowStartedAt: string | null;
  /** Chat's own amount for one window, whether it is an exception for this person (goals use the usual amount plus extra usage), and whether extra usage is running. */
  replies: { perWindow: number; exception: boolean; extra: boolean; windowHours: number };
  runsToday: { used: number; max: number };
  waiting: WaitingItem[];
  /** Bricks on the person's own key: nothing they do is counted here. */
  ownKeyBricks: { id: string; name: string }[];
  runs: GoalRun[];
}

export async function goalUsage(personId: string, now: Date = new Date()): Promise<GoalUsage> {
  const [standing, limits, brickLimits] = await Promise.all([goalsStanding(personId, now), getUniverseAiReplyLimits(), getBrickLimits()]);
  const dayRuns = { ...UNIVERSE_AI_RUN, state: { not: 'queued' }, NOT: NEVER_RAN, claimedAt: { gt: new Date(now.getTime() - DAY) }, item: { ownerId: personId, kind: { not: 'reminder' } } };
  const liveBrick = { ownerId: personId, roomId: null, deletedAt: null };
  // Their own keys only: a Brick pinned to one of the server's providers is paid for by nobody of theirs and is counted like any other
  const ownKeys = (await prisma.botsAiProvider.findMany({ where: { ownerId: personId }, select: { providerId: true } })).map((key) => key.providerId);
  const [today, ownKeyBricks, held, extra] = await Promise.all([
    prisma.brickItemRun.count({ where: dayRuns }),
    prisma.bot.findMany({ where: { ...liveBrick, aiProviderRef: { in: ownKeys } }, select: { id: true, name: true }, orderBy: { createdAt: 'asc' } }),
    // What can wait at all: an item that is on, on a Brick that is on, on Universe AI, and not a reminder (fixed text, no AI)
    prisma.brickItem.findMany({
      where: {
        ownerId: personId,
        state: 'on',
        kind: { not: 'reminder' },
        bot: { ...liveBrick, enabled: true, aiProviderRef: UNIVERSE_AI_REF },
        OR: [{ heldSince: { not: null } }, { nextDueAt: { lte: now } }],
      },
      select: { id: true, botId: true, kind: true, words: true, heldSince: true, nextDueAt: true, bot: { select: { name: true } } },
      orderBy: { nextDueAt: 'asc' },
      take: LISTED,
    }),
    runningExtra(personId, now),
  ]);
  // At the runs of a day, a run is free again when enough of the counted ones are a day old
  const dailyFull = today >= brickLimits.runsPerDay;
  const freeAt = dailyFull
    ? (await prisma.brickItemRun.findMany({ where: dayRuns, select: { claimedAt: true }, orderBy: { claimedAt: 'asc' }, skip: today - brickLimits.runsPerDay, take: 1 }))[0]?.claimedAt
    : undefined;
  const waiting: WaitingItem[] = [];
  for (const item of held) {
    // The window or the share comes first, as it does when a run is handed out. A held item with room again is about to run: not waiting
    const reason = standing.hold ?? (dailyFull ? 'daily_runs' : null);
    if (!reason) continue;
    // With both used up, the later of the two is when it can run
    const freeDay = freeAt ? new Date(freeAt.getTime() + DAY) : null;
    const eligible = reason === 'daily_runs' ? freeDay : freeDay && standing.resumesAt && freeDay > standing.resumesAt ? freeDay : standing.resumesAt;
    waiting.push({ itemId: item.id, brickId: item.botId, brickName: item.bot.name, kind: item.kind, words: item.words, reason, eligibleAt: eligible?.toISOString() ?? null });
  }

  const perWindow = await repliesPerWindowFor(personId, limits.signedIn, now);
  // With no personal limit nothing is held, and the runs are still theirs to see: those of the running window, or of the last window's length
  let since = standing.windowStart;
  if (standing.noLimit) {
    const running = await prisma.replyWindow.findUnique({ where: { key: `ua:person:${personId}` }, select: { startedAt: true } });
    const length = limits.windowHours * 60 * 60 * 1000;
    since = running && running.startedAt.getTime() + length > now.getTime() ? running.startedAt : new Date(now.getTime() - length);
  }
  return {
    state: standing.noLimit ? 'no_limit' : standing.hold ?? 'ok',
    total: standing.total,
    percent: standing.percent,
    share: standing.share,
    split: { chat: standing.chat, tasks: standing.tasks, inFlight: standing.inFlight },
    resumesAt: standing.resumesAt?.toISOString() ?? null,
    windowStartedAt: since?.toISOString() ?? null,
    replies: { perWindow: perWindow * (extra?.multiplier ?? 1), exception: perWindow !== limits.signedIn, extra: extra !== null && (extra.noLimit || (extra.multiplier ?? 1) > 1), windowHours: limits.windowHours },
    runsToday: { used: today, max: brickLimits.runsPerDay },
    waiting,
    ownKeyBricks,
    runs: since ? await windowRuns(personId, since, now) : [],
  };
}

/** One line for each run that has counted a step in this window, or still holds a place in it, newest first. A retried run is one line. */
async function windowRuns(personId: string, since: Date, now: Date): Promise<GoalRun[]> {
  // Running means what holds a place: a claimed run whose lease is over (it crashed) is neither running nor holding one
  const rows = await prisma.$queryRaw<{ id: string; bot_id: string; name: string; kind: string; claimed_at: Date; manual: boolean; running: boolean; steps: bigint }[]>(Prisma.sql`
    SELECT r."id", b."id" AS bot_id, b."name", i."kind", r."claimed_at", r."manual", (r."state" = 'claimed' AND r."lease_until" > ${now}) AS running,
      (SELECT count(*) FROM "bots_ai_usage" a WHERE a."brick_run_id" = r."id" AND a."channel" = 'task' AND ${countedUsage(personId, since)}) AS steps
    FROM "brick_item_runs" r
    JOIN "brick_items" i ON i."id" = r."item_id"
    JOIN "bots" b ON b."id" = i."bot_id"
    WHERE i."owner_id" = ${personId} AND i."kind" <> 'reminder' AND r."universe_ai"
      AND ((r."state" = 'claimed' AND r."lease_until" > ${now}) OR EXISTS (SELECT 1 FROM "bots_ai_usage" a WHERE a."brick_run_id" = r."id" AND a."channel" = 'task' AND ${countedUsage(personId, since)}))
    ORDER BY r."claimed_at" DESC, r."id" DESC
    LIMIT ${LISTED}`);
  return rows.map((row) => ({
    id: row.id,
    brickId: row.bot_id,
    brickName: row.name,
    kind: row.kind,
    at: row.claimed_at.toISOString(),
    manual: row.manual,
    running: row.running,
    steps: Number(row.steps),
  }));
}

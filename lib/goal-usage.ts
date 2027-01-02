import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { readCadence } from '@/lib/brick-item-time';
import { recoverableRunSql, alreadyCountedToday, withinCheckHours, countedDayRuns, countedUsage, holdsOnUniverse, paidByUniverse, placesHeld, dayRunFreeAt, goalsStanding, ownAccountOf, wordFor, type GoalsHold, type WaitsForWord } from '@/lib/brick-items';
import { getBrickLimits, getUniverseAiReplyLimits } from '@/lib/bot-limits';

/**
 * What a person's Usage page says about goals and tasks (universe-ux #71, step 1): how much of their share is used, what is waiting and
 * why, and one line for each run of this window. Reading only: nothing here changes a limit, a count, a run or a window.
 */

/** As many as a page shows. A window can hold more runs than this: the rest are counted and said, never dropped in silence. */
const LISTED = 50;

export interface WaitingItem {
  itemId: string;
  brickId: string;
  brickName: string;
  /** reminders never wait; schedule, watch or goal */
  kind: string;
  /** The person's own words for the task, shown to them only when they ask to see it. */
  words: string;
  /** `needs_go_on`: the Brick is on an AI account of theirs they have not said go on for, so it waits for their word, at no set time. */
  reason: GoalsHold | 'daily_runs' | 'needs_go_on';
  eligibleAt: string | null;
  /** With `needs_go_on`: that account's name, and what "Go on" sends back. */
  goOn?: WaitsForWord;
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
  /** The person's number of replies is none: nothing carries on at any time, so no time is given here or on what waits. */
  noUsage?: true;
  resumesAt: string | null;
  windowStartedAt: string | null;
  /** Chat's own amount for one window, whether it is an exception for this person (goals use it too), and whether extra usage is running. */
  replies: { perWindow: number; exception: boolean; extra: boolean; windowHours: number };
  runsToday: { used: number; max: number };
  waiting: WaitingItem[];
  /** How many more wait past the ones in `waiting`. */
  moreWaiting: number;
  /** Bricks on the person's own key: nothing they do is counted here. */
  ownKeyBricks: { id: string; name: string }[];
  /** The newest runs, up to what a page shows. */
  runs: GoalRun[];
  /** Runs of this stretch that are not in `runs`, and the steps they counted. */
  moreRuns: { runs: number; steps: number };
  /** Steps counted as goals and tasks that no run line can show: the call named no run, or one that is gone. */
  stepsWithoutRun: number;
}

export async function goalUsage(personId: string, now: Date = new Date()): Promise<GoalUsage> {
  const [limits, brickLimits] = await Promise.all([getUniverseAiReplyLimits(), getBrickLimits()]);
  const liveBrick = { ownerId: personId, roomId: null, deletedAt: null };
  // Their own keys only: a Brick pinned to one of the server's providers is paid for by nobody of theirs and is counted like any other
  const ownKeys = (await prisma.botsAiProvider.findMany({ where: { ownerId: personId }, select: { providerId: true } })).map((key) => key.providerId);
  // The figures and the lines of the runs are read from ONE snapshot, so they add up: a step written while this reads is in both or in neither
  const { standing, since, split, listed, recoveries } = await prisma.$transaction(
    async (tx) => {
      const standing = await goalsStanding(personId, now, tx, { signedIn: limits.signedIn, windowHours: limits.windowHours, goalsShare: brickLimits.goalsShare });
      // With no personal limit nothing is held, and the runs are still theirs to see: those of the running window, or of the last window's length
      let since = standing.windowStart;
      let split = { chat: standing.chat, tasks: standing.tasks, inFlight: standing.inFlight };
      if (standing.noLimit && !since) {
        // No window is running: the figures are counted over the same stretch as the runs
        since = new Date(now.getTime() - limits.windowHours * 60 * 60 * 1000);
        const [counted] = await tx.$queryRaw<{ counted: bigint; tasks: bigint; in_flight: bigint }[]>(Prisma.sql`
          SELECT count(*) AS counted, count(*) FILTER (WHERE a."channel" = 'task') AS tasks, ${placesHeld(personId, since, now)} AS in_flight
          FROM "bots_ai_usage" a WHERE ${countedUsage(personId, since)}`);
        split = { chat: Number(counted.counted) - Number(counted.tasks), tasks: Number(counted.tasks), inFlight: Number(counted.in_flight) };
      }
      // Read the recoveries in the same snapshot as the totals. A dropped run holds no in-flight
      // place. Its own counted steps affect the whole window, but never compete for its share again.
      const recoveries = await tx.$queryRaw<{ itemId: string; universeAi: boolean; claimedAt: Date; steps: bigint }[]>(Prisma.sql`
        SELECT i.id AS "itemId", r.universe_ai AS "universeAi", r.claimed_at AS "claimedAt",
          ${since && standing.hold === 'share_full' ? Prisma.sql`(SELECT count(*) FROM bots_ai_usage a
            WHERE a.brick_run_id = r.id AND a.channel = 'task' AND ${countedUsage(personId, since)})` : Prisma.sql`0::bigint`} AS steps
        FROM brick_items i JOIN brick_item_runs r ON r.id = (${recoverableRunSql})
        WHERE i.owner_id = ${personId} AND i.state = 'on' AND i.kind <> 'reminder'
          AND (i.held_since IS NOT NULL OR i.next_due_at <= ${now})`);
      return { standing, since, split, recoveries, listed: since ? await windowRuns(tx, personId, since, now) : { runs: [], allRuns: 0, allSteps: 0 } };
    },
    // Room for a heavy account: the default 5 s would fail the page where separate reads only took longer
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 10_000, timeout: 30_000 },
  );
  const [today, ownKeyBricks, held] = await Promise.all([
    prisma.brickItemRun.count({ where: countedDayRuns(personId, now) }),
    prisma.bot.findMany({ where: { ...liveBrick, aiProviderRef: { in: ownKeys } }, select: { id: true, name: true, aiProviderRef: true, ownerId: true, aiModel: true }, orderBy: { createdAt: 'asc' } }),
    // What can wait at all: an item that is on, on a Brick that is on, and not a reminder (fixed text, no AI). Which of them
    // Universe AI pays for is asked below
    prisma.brickItem.findMany({
      where: {
        ownerId: personId,
        state: 'on',
        kind: { not: 'reminder' },
        bot: { ...liveBrick, enabled: true },
        OR: [{ heldSince: { not: null } }, { nextDueAt: { lte: now } }],
      },
      select: { id: true, botId: true, kind: true, words: true, cadence: true, timeZone: true, heldSince: true, heldGoOnRef: true, nextDueAt: true, bot: { select: { name: true, aiProviderRef: true, ownerId: true, aiModel: true } } },
      orderBy: { nextDueAt: 'asc' },
    }),
  ]);
  // Who pays is asked once for each provider and model a Brick of theirs is on
  const payer = new Map<string, boolean>();
  const onUniverse = async (bot: { aiProviderRef: string | null; ownerId: string | null; aiModel: string | null }) => {
    if (!bot.aiProviderRef) return false;
    const key = `${bot.aiProviderRef}\n${bot.aiModel ?? ''}`;
    if (!payer.has(key)) payer.set(key, await paidByUniverse(prisma, bot));
    return payer.get(key) as boolean;
  };
  const dailyFull = today >= brickLimits.runsPerDay;
  const freeDay = dailyFull ? await dayRunFreeAt(personId, now, brickLimits.runsPerDay) : null;
  // Who waits for the owner's word is asked once for each provider and model too, by the same rule as the list of a Brick's tasks
  const accounts = new Map<string, Awaited<ReturnType<typeof ownAccountOf>>>();
  const accountOf = async (bot: { aiProviderRef: string | null; ownerId: string | null; aiModel: string | null }) => {
    const key = `${bot.aiProviderRef ?? ''}\n${bot.aiModel ?? ''}`;
    if (!accounts.has(key)) accounts.set(key, await ownAccountOf(bot));
    return accounts.get(key) as Awaited<ReturnType<typeof ownAccountOf>>;
  };
  const forWord: WaitingItem[] = [];
  const forUsage: WaitingItem[] = [];
  const byItem = new Map(recoveries.map(run => [run.itemId, run]));
  for (const item of held) {
    const row = { itemId: item.id, brickId: item.botId, brickName: item.bot.name, kind: item.kind, words: item.words };
    if (!(await onUniverse(item.bot))) {
      // It was held on Universe AI and its Brick has since moved to an account of theirs: until "Go on" nothing hands it out
      const own = item.heldSince ? await accountOf(item.bot) : null;
      if (own && item.heldGoOnRef !== own.key) forWord.push({ ...row, reason: 'needs_go_on', eligibleAt: null, goOn: wordFor(own, item) });
      continue;
    }
    // The window or the share comes first, as it does when a run is handed out. A held item with room again is about to run: not waiting
    const back = byItem.get(item.id) ?? null;
    const day = alreadyCountedToday(back, now) ? null : freeDay;
    const hasRoom = back && standing.hold === 'share_full' && standing.tasks - Number(back.steps) + standing.inFlight < standing.share;
    const usage = hasRoom ? null : standing.hold;
    const reason = usage ?? (day ? 'daily_runs' : null);
    if (!reason) continue;
    const until = usage ? standing.resumesAt : null;
    const eligible = day && (!until || day > until) ? day : until;
    const eligibleAt = standing.noUsage || !eligible ? null : withinCheckHours(readCadence(item.cadence), item.timeZone, eligible).toISOString();
    forUsage.push({ ...row, reason, eligibleAt });
  }
  // What needs their word comes first: it is the one thing here that only they can move
  const everyWait = [...forWord, ...forUsage];
  const waiting = everyWait.slice(0, LISTED);

  // A Brick whose own key is down and set to use Universe AI is counted here like any other
  const onOwnKey: { id: string; name: string }[] = [];
  for (const bot of ownKeyBricks) if (!(await onUniverse(bot))) onOwnKey.push({ id: bot.id, name: bot.name });

  return {
    state: standing.noLimit ? 'no_limit' : standing.hold ?? 'ok',
    total: standing.total,
    percent: standing.percent,
    share: standing.share,
    split,
    ...(standing.noUsage ? { noUsage: true as const } : {}),
    resumesAt: standing.noUsage ? null : standing.resumesAt?.toISOString() ?? null,
    windowStartedAt: since?.toISOString() ?? null,
    replies: {
      perWindow: standing.noLimit ? standing.base : standing.total,
      exception: standing.base !== limits.signedIn,
      extra: standing.noLimit || standing.total > standing.base,
      windowHours: limits.windowHours,
    },
    runsToday: { used: today, max: brickLimits.runsPerDay },
    waiting,
    moreWaiting: everyWait.length - waiting.length,
    ownKeyBricks: onOwnKey,
    runs: listed.runs,
    moreRuns: { runs: listed.allRuns - listed.runs.length, steps: listed.allSteps - listed.runs.reduce((sum, run) => sum + run.steps, 0) },
    stepsWithoutRun: Math.max(0, split.tasks - listed.allSteps),
  };
}

/**
 * One line for each run that has counted a step in this window, or still holds a place in it, newest first. A retried run is one line.
 * `allRuns` and `allSteps` are over every such run, the ones past the listed ones included.
 */
async function windowRuns(db: Prisma.TransactionClient, personId: string, since: Date, now: Date): Promise<{ runs: GoalRun[]; allRuns: number; allSteps: number }> {
  // Running means what holds a place: a claimed run whose lease is over (it crashed) is neither running nor holding one
  const rows = await db.$queryRaw<{ id: string; bot_id: string; name: string; kind: string; claimed_at: Date; manual: boolean; running: boolean; steps: bigint; all_runs: bigint; all_steps: bigint }[]>(Prisma.sql`
    SELECT listed.*, count(*) OVER () AS all_runs, COALESCE(sum(listed."steps") OVER (), 0)::bigint AS all_steps FROM (
    SELECT r."id", b."id" AS bot_id, b."name", i."kind", r."claimed_at", r."manual", (r."state" = 'claimed' AND r."lease_until" > ${now}) AS running,
      (SELECT count(*) FROM "bots_ai_usage" a WHERE a."brick_run_id" = r."id" AND a."channel" = 'task' AND ${countedUsage(personId, since)}) AS steps
    FROM "brick_item_runs" r
    JOIN "brick_items" i ON i."id" = r."item_id"
    JOIN "bots" b ON b."id" = i."bot_id"
    WHERE i."owner_id" = ${personId} AND i."kind" <> 'reminder'
      AND ((r."state" = 'claimed' AND r."lease_until" > ${now} AND ${holdsOnUniverse}) OR EXISTS (SELECT 1 FROM "bots_ai_usage" a WHERE a."brick_run_id" = r."id" AND a."channel" = 'task' AND ${countedUsage(personId, since)}))
    ) AS listed
    ORDER BY listed."claimed_at" DESC, listed."id" DESC
    LIMIT ${LISTED}`);
  const runs = rows.map((row) => ({
    id: row.id,
    brickId: row.bot_id,
    brickName: row.name,
    kind: row.kind,
    at: row.claimed_at.toISOString(),
    manual: row.manual,
    running: row.running,
    steps: Number(row.steps),
  }));
  return { runs, allRuns: Number(rows[0]?.all_runs ?? 0), allSteps: Number(rows[0]?.all_steps ?? 0) };
}

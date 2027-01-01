import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { monthOf } from '@/lib/meter-values';
import { firstDue, localParts } from '@/lib/brick-item-time';
import { appUseStoppedBy } from '@/lib/app-use-cap';
import { capExemptConnection } from '@/lib/provider-apps/resolve';
import { POLLED_EVENT_MICROS, TRIGGER_EVENT_MICROS } from '@/lib/composio-rates';

/**
 * The scheduler's part of a watch on an App (approved item 44): what a run of it is told it was woken by, and the owner's
 * most a day. Kept apart from lib/brick-wake so the scheduler and the wake screens never import each other in a circle.
 */

const DAY = 24 * 60 * 60 * 1000;
/**
 * Many at once are read together (approved 26 Dec 2026): the first is looked at at once, what arrives in the next 5 minutes is
 * looked at together, then 10, 20 and up to 30 while more keeps coming. After a quiet spell, at once again.
 */
export const GROUP_MINUTES = [5, 10, 20, 30];
/** Whether a watch looks on this day of the person's week (0 is Sunday). No days kept is every day. */
export function allowedDay(days: number[], timeZone: string, now: Date): boolean {
  if (days.length === 0) return true;
  const { year, month, day } = localParts(now.getTime(), timeZone);
  return days.includes(new Date(Date.UTC(year, month - 1, day)).getUTCDay());
}

/** How long after its time a look may start and still be "a few minutes after the one before". */
const LATE_LOOK = 10 * 60 * 1000;

/** What a run is told about its wake. Never anything the App sent: the Brick reads the App itself, as it may. */
export interface RunWake {
  app: string;
  eventName: string | null;
  /** Orbit's own address of the App's picture, when it has one. */
  logo?: string | null;
  /** When what woke it arrived; null when nothing is known to have arrived, also for a catch-up look. */
  arrivedAt: string | null;
  /** This look follows the one before by a few minutes: what it reads came in since, so it says how many more. */
  more?: boolean;
  /** A catch-up look (nothing is known to have arrived): owed since when, so one that fails is owed again. */
  catchUpAt?: string;
  /** The App could not tell us between these two times, and this run is the look after. `signedOut`: its owner had to sign in again. */
  away: { from: string; to: string; signedOut?: true } | null;
  /** This is the last wake of the day's most: when it can be woken again, and the most. */
  restsUntil: string | null;
  maxPerDay: number | null;
  /** The App's search this watch is on, and the same in the person's words; absent when everything new wakes it. */
  search?: string;
  looksFor?: string;
  /** This look is the daily one at what the search left out: how many there are to check. */
  leftOut?: number;
}

/**
 * Switching to a personal App key retires an older daily maximum and its rest. Keep the grouping window.
 * The scheduler still checks the owner's days before taking a look, including one already waiting.
 */
export async function clearWakeMaximum(db: Prisma.TransactionClient | typeof prisma, wake: { itemId: string; maxPerDay: number | null; restingUntil: Date | null }): Promise<void> {
  if (wake.maxPerDay === null) return;
  const cleared = { maxPerDay: null, restingUntil: null };
  await db.brickWake.updateMany({ where: { itemId: wake.itemId, maxPerDay: wake.maxPerDay }, data: cleared });
  Object.assign(wake, cleared);
}

/**
 * Called under the item's row lock, before a run is made. `hold` when the day's most is used up (the wake rests until the
 * oldest of them is a day old, and the item keeps nothing due). `wake` is what to keep on the run; null for any other item.
 * A run the owner asked for (Run now) is extra: it neither counts nor waits.
 */
export async function takeWake(tx: Prisma.TransactionClient, itemId: string, now: Date, manual: boolean, recovering?: { id: string; wake: unknown }): Promise<{ hold: boolean; wake: RunWake | null; until?: Date }> {
  const wake = await tx.brickWake.findUnique({ where: { itemId } });
  if (!wake) return { hold: false, wake: null };
  if (wake.event && wake.maxPerDay !== null) {
    // The key may have changed since the event was delivered.
    const grant = await tx.botMcpServer.findUnique({ where: { id: wake.serverId }, select: { connection: { select: { connectKind: true } } } });
    if (capExemptConnection(grant?.connection?.connectKind ?? null)) await clearWakeMaximum(tx, wake);
  }
  if (!manual && wake.days.length) {
    const { timeZone } = await tx.brickItem.findUniqueOrThrow({ where: { id: itemId }, select: { timeZone: true } });
    if (!allowedDay(wake.days, timeZone, now)) {
      // Not one of the person's days: it waits for the next one, and looks once then if something arrived
      const next = firstDue({ type: 'daily', time: '00:00', days: wake.days }, timeZone, now)!;
      // A watch on a timer goes on from that day; one that is told of things rests until then
      if (!wake.event) return { hold: true, wake: null, until: next };
      await tx.brickWake.update({ where: { itemId }, data: { restingUntil: next } });
      return { hold: true, wake: null };
    }
  }
  const rest: Prisma.BrickWakeUpdateInput = {};
  let restsUntil: Date | null = null;
  if (!manual && wake.event && wake.maxPerDay !== null) {
    const counted = await tx.brickItemRun.findMany({
      where: { itemId, manual: false, itemReminder: false, claimedAt: { gt: new Date(now.getTime() - DAY) }, NOT: { state: 'dropped', attempts: 0 }, ...(recovering ? { id: { not: recovering.id } } : {}) },
      orderBy: { claimedAt: 'asc' },
      select: { claimedAt: true },
    });
    if (counted.length >= wake.maxPerDay) {
      // What was waiting to be looked at is still owed: it is looked at once after the rest
      const restingUntil = new Date(counted[counted.length - wake.maxPerDay].claimedAt.getTime() + DAY);
      await tx.brickWake.update({ where: { itemId }, data: { restingUntil, arrivedAt: wake.arrivedAt ?? now, catchUp: wake.arrivedAt ? wake.catchUp : true } });
      return { hold: true, wake: null };
    }
    if (counted.length + 1 >= wake.maxPerDay) {
      restsUntil = new Date((counted[0]?.claimedAt ?? now).getTime() + DAY);
      rest.restingUntil = restsUntil;
    }
  }
  const away: RunWake['away'] = wake.awaySince && wake.awayUntil ? { from: wake.awaySince.toISOString(), to: wake.awayUntil.toISOString(), ...(wake.awaySignIn ? { signedOut: true as const } : {}) } : null;
  const read = { arrivedAt: null, catchUp: false, leftOut: null, ...(away ? { awaySince: null, awayUntil: null, awaySignIn: false } : {}) };
  // At a pace, what arrives waits until that long after this look (lib/brick-wake-pace.ts)
  const paced = !manual && wake.event && wake.paceMinutes ? { windowStep: 0, windowUntil: new Date(now.getTime() + wake.paceMinutes * 60 * 1000) } : null;
  // A run taken back was woken once already: it keeps what woke it and its place in the day, and reads what has arrived since
  const admitted = recovering?.wake as RunWake | null | undefined;
  if (admitted) {
    await tx.brickWake.update({ where: { itemId }, data: { ...rest, ...paced, ...read } });
    const leftOut = admitted.leftOut ?? wake.leftOut;
    return { hold: false, wake: { ...admitted, away: admitted.away ?? away, restsUntil: restsUntil?.toISOString() ?? null, maxPerDay: wake.maxPerDay, ...(leftOut ? { leftOut } : {}) } };
  }
  let more = false;
  if (paced) Object.assign(rest, paced);
  else if (!manual && wake.event) {
    // Only while the look before was minutes ago: after a long wait (usage used up) this one is a first look again
    const follows = wake.arrivedAt !== null && wake.windowUntil !== null && wake.arrivedAt <= wake.windowUntil && now.getTime() - wake.windowUntil.getTime() <= LATE_LOOK;
    // Only an arrival says more came in: a look that finishes what an earlier one left is paced the same and claims none
    more = follows && !wake.catchUp;
    const step = follows ? Math.min(wake.windowStep + 1, GROUP_MINUTES.length - 1) : 0;
    rest.windowStep = step;
    rest.windowUntil = new Date(now.getTime() + GROUP_MINUTES[step] * 60 * 1000);
  }
  await tx.brickWake.update({ where: { itemId }, data: { ...rest, ...read } });
  const owedSince = wake.arrivedAt?.toISOString() ?? null;
  return {
    hold: false,
    wake: {
      app: wake.appName,
      eventName: wake.eventName,
      logo: wake.logo,
      arrivedAt: wake.catchUp ? null : owedSince,
      ...(wake.catchUp && owedSince ? { catchUpAt: owedSince } : {}),
      ...(more ? { more: true } : {}),
      away,
      restsUntil: restsUntil?.toISOString() ?? null,
      maxPerDay: wake.maxPerDay,
      ...(wake.search ? { search: wake.search, ...(wake.looksFor ? { looksFor: wake.looksFor } : {}) } : {}),
      ...(wake.leftOut ? { leftOut: wake.leftOut } : {}),
    },
  };
}

/**
 * A woken run that did not get to look (it failed, or was dropped unreported): what it was to look at is still owed, so it is
 * put back. With `retryAt` the watch is due again then; the most a day still holds it (takeWake).
 */
export async function owedAgain(tx: Prisma.TransactionClient, itemId: string, runWake: unknown, retryAt: Date | null): Promise<void> {
  const run = runWake as RunWake | null | undefined;
  const owed = run?.arrivedAt ?? run?.catchUpAt ?? run?.away?.to;
  if (!run || !owed) return;
  const wake = await tx.brickWake.findUnique({ where: { itemId } });
  if (!wake?.event) return;
  // Something that arrived while the run was out stays an arrival
  const arrived = run.arrivedAt ?? (wake.arrivedAt && !wake.catchUp ? wake.arrivedAt.toISOString() : null);
  await tx.brickWake.update({
    where: { itemId },
    data: {
      arrivedAt: new Date(arrived ?? owed),
      catchUp: arrived === null,
      // A first look that did not happen is tried again as a first one: nothing "more" came in since a look nobody saw
      ...(run.more ? {} : { windowUntil: null }),
      ...(run.away && !wake.awaySince ? { awaySince: new Date(run.away.from), awayUntil: new Date(run.away.to), awaySignIn: run.away.signedOut === true } : {}),
      ...(run.leftOut ? { leftOut: run.leftOut } : {}),
    },
  });
  if (retryAt) await tx.brickItem.updateMany({ where: { id: itemId, state: 'on' }, data: { nextDueAt: retryAt } });
}

/**
 * A look that ran to its last step with drafts written may have left messages unread: the watch looks again once the time in
 * which what arrives is read together is over. Nothing arrived for that, so the run is not told that something did.
 */
export async function owedMore(tx: Prisma.TransactionClient, itemId: string, now: Date): Promise<void> {
  const wake = await tx.brickWake.findUnique({ where: { itemId }, select: { event: true, windowUntil: true, arrivedAt: true } });
  if (!wake?.event) return;
  if (!wake.arrivedAt) await tx.brickWake.update({ where: { itemId }, data: { arrivedAt: now, catchUp: true } });
  const until = wake.windowUntil && wake.windowUntil > now ? wake.windowUntil : now;
  await tx.brickItem.updateMany({ where: { id: itemId, state: 'on', nextDueAt: null }, data: { nextDueAt: until } });
}

/** One owner's watches that wait because App use is used up: which Apps, and when App use is there again. */
export interface AppUsePause {
  itemId: string;
  brickId: string;
  userId: string;
  matrixUserId: string | null;
  apps: string[];
  /** The first of those watches in their own words: the line is said in the language they are written in. */
  words: string;
  timeZone: string;
  resumesAt: string;
  waitId: string;
}

/**
 * The one line owed when App use is used up and watches stop hearing (decided 25 Dec 2026): one for each owner a month, naming
 * every App that waits. Handed out again after `retryMs` until it is confirmed said.
 */
export async function claimAppUsePauses(now: Date, retryMs: number, limit: number): Promise<AppUsePause[]> {
  const month = monthOf(now);
  const retryBefore = new Date(now.getTime() - retryMs);
  const owed = await prisma.$queryRaw<{ owner_id: string }[]>(Prisma.sql`
    SELECT DISTINCT i."owner_id" FROM "brick_wakes" w
    JOIN "brick_items" i ON i."id" = w."item_id"
    JOIN "bots" b ON b."id" = i."bot_id"
    WHERE w."no_room_since" IS NOT NULL AND i."state" = 'on'
      AND b."enabled" = true AND b."deleted_at" IS NULL AND b."room_id" IS NULL AND b."owner_id" = i."owner_id"
      AND NOT EXISTS (SELECT 1 FROM "brick_wake_pauses" p WHERE p."owner_id" = i."owner_id"
        AND p."month_start" >= ${month.start} AND (p."told_at" IS NOT NULL OR p."notice_at" > ${retryBefore}))
    LIMIT ${limit}`);
  const notices: AppUsePause[] = [];
  for (const { owner_id: ownerId } of owed) {
    try {
      // The mark may be from a month that has ended, not yet forgotten: say it only if App use is still used up now
      // An event the provider looks for itself costs more, so room for a cheaper one may not be room for what stopped
      const polled = await prisma.brickWake.count({ where: { noRoomSince: { not: null }, polled: true, item: { ownerId, state: 'on' } } });
      const stopped = await appUseStoppedBy(ownerId, polled > 0 ? POLLED_EVENT_MICROS : TRIGGER_EVENT_MICROS, now);
      if (stopped !== 'month' && stopped !== 'person') continue;
      const notice = await prisma.$transaction(async (tx) => {
        // A wait that goes on into a new month starts again with it: a new line to the chat server, which an answer to last month's cannot close
        await tx.brickWake.updateMany({ where: { noRoomSince: { lt: month.start }, item: { ownerId } }, data: { noRoomSince: month.start } });
        const rows = await tx.brickWake.findMany({
          where: { noRoomSince: { not: null }, item: { ownerId, state: 'on', bot: { enabled: true, deletedAt: null, roomId: null, ownerId } } },
          // The same first watch whoever asks, so a line handed out twice is the same line to the chat server
          orderBy: { itemId: 'asc' },
          include: { item: { include: { owner: { select: { uuid: true, matrixChatId: true } } } } },
        });
        const first = rows[0];
        if (!first) return null;
        // Claimed by the write itself: another server asking at the same moment changes nothing and says nothing
        const claimed = await tx.$queryRaw<{ owner_id: string }[]>(Prisma.sql`
          INSERT INTO "brick_wake_pauses" AS p ("owner_id", "month_start", "notice_at") VALUES (${ownerId}, ${month.start}, ${now})
          ON CONFLICT ("owner_id") DO UPDATE SET "month_start" = EXCLUDED."month_start", "notice_at" = EXCLUDED."notice_at", "told_at" = NULL
            WHERE p."month_start" < EXCLUDED."month_start" OR (p."told_at" IS NULL AND p."notice_at" <= ${retryBefore})
          RETURNING "owner_id"`);
        if (!claimed.length) return null;
        return {
          itemId: first.itemId,
          brickId: first.item.botId,
          userId: first.item.owner.uuid,
          matrixUserId: first.item.owner.matrixChatId,
          apps: [...new Set(rows.map((row) => row.appName))],
          words: first.item.words,
          timeZone: first.item.timeZone,
          resumesAt: month.end.toISOString(),
          waitId: first.noRoomSince!.toISOString(),
        } satisfies AppUsePause;
      });
      if (notice) notices.push(notice);
    } catch (error) {
      console.error('[BrickWake] Could not hand out a used-up line:', error instanceof Error ? error.message : 'unknown');
    }
  }
  return notices;
}

/** The line was said, so that owner is told for this month. False when this was no such line. */
export async function markAppUsePauseTold(itemId: string, since: Date): Promise<boolean> {
  const wake = await prisma.brickWake.findFirst({ where: { itemId, noRoomSince: since }, select: { item: { select: { ownerId: true } } } });
  if (!wake) return false;
  await prisma.brickWakePause.updateMany({ where: { ownerId: wake.item.ownerId, monthStart: monthOf(since).start, toldAt: null }, data: { toldAt: new Date() } });
  return true;
}

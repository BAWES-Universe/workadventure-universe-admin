/**
 * The good news a person's Brick tells them about their own work on Discover (31 Dec 2026). The rules in one place:
 *  - At most one piece of news a week for each person.
 *  - The first star, once for each page or template, only while it has under five public stars, and never on the day it was
 *    given: with no name and no time.
 *  - Then milestones: 5, 25 and 100 people opened a page (Bricks made, for a template), and a page entering Trending.
 *    Each is said once. Passing 25 also uses up 5. A template's milestones passed before counting began are never "just".
 *  - Said from noon to 8 PM where the person is, when their time zone is known, else from 09:00 UTC.
 *  - Never about a zero, and nothing outside the person's own chat with their Brick.
 * The bot server asks for what is due, says it, and confirms. One that is not confirmed is handed out again with the same id.
 */
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { countedPerson, countingSince, madeCount, openedCount, PUBLIC_OPEN_SQL, rankings, starCount, startOfDay } from '@/lib/discover-counts';
import { frontRows, NUMBER_FROM, type Ranked } from '@/lib/discover-rank';
import { isTimeZone, localParts, zonedToUtc } from '@/lib/brick-item-time';

const HOUR = 60 * 60_000;
const WEEK = 7 * 24 * HOUR;
/** Where no time zone is known, news goes out from this hour (UTC), noon in Kuwait. */
export const NEWS_FROM_HOUR = 9;
/** Where it is known, from noon to 8 PM there. Fixed hours, so an arrival says nothing about when a star was given. */
export const NEWS_LOCAL_HOURS = { from: 12, until: 20 };
export const MILESTONES = [100, 25, 5] as const;
const BATCH = 20;

export type NewsKind = 'trending' | 'first_star' | 'people' | 'made';

export interface GoodNews {
  id: string;
  brickId: string;
  userId: string;
  matrixUserId: string;
  news: NewsKind;
  title: string;
  /** The milestone reached: 5, 25 or 100. */
  count?: number;
  /** For people: how many of them made their own copy, from five up to the milestone. */
  copies?: number;
  /** For people, on work listed before counting began: when it began. */
  since?: string;
  /** The person's time zone when it is known, to write `since` as their date. */
  timeZone?: string;
}

type Subject = Pick<Ranked, 'kind' | 'subjectId' | 'maker' | 'title' | 'firstListed'>;
type Counts = {
  kind: string;
  id: string;
  /** When the earliest public star that still stands was given, and how many stand. */
  firstStar: Date | null;
  stars: number;
  count: number;
  /** Different people who both opened it and made their own copy. */
  copies: number;
  /** For a template: Bricks made before counting began, so those milestones are old news. */
  before: number;
};
type Brick = { userId: string; brickId: string; uuid: string; matrixUserId: string };
type Clock = { open: boolean; today: Date; timeZone?: string };

const keyOf = (kind: string, subjectId: string, news: string) => `${kind}:${subjectId}:${news}`;
const newsOf = (stored: string): NewsKind => (stored.startsWith('people_') ? 'people' : stored.startsWith('made_') ? 'made' : (stored as NewsKind));
const milestoneOf = (stored: string) => Number(stored.slice(stored.indexOf('_') + 1));

async function countsOf(items: Subject[], since: Date): Promise<Counts[]> {
  const pages = items.filter((item) => item.kind === 'artifact').map((item) => item.subjectId);
  const templates = items.filter((item) => item.kind === 'brick_template').map((item) => item.subjectId);
  return prisma.$queryRaw<Counts[]>(Prisma.sql`
    SELECT 'artifact' AS kind, a."id",
      (SELECT min(s."counted_at") FROM "artifact_stars" s JOIN "users" u ON u."id" = s."user_id" AND NOT u."is_guest"
        WHERE s."artifact_id" = a."id" AND s."user_id" IS DISTINCT FROM a."owner_id") AS "firstStar",
      ${starCount('artifact', Prisma.sql`a."id"`, Prisma.sql`a."owner_id"`)} AS stars,
      ${openedCount(Prisma.sql`a."id"`, Prisma.sql`a."owner_id"`)} AS count,
      (SELECT count(DISTINCT c."owner_id")::int FROM "artifacts" c
        WHERE c."copied_from_id" = a."id" AND c."owner_id" IS DISTINCT FROM a."owner_id"
          AND EXISTS (SELECT 1 FROM "artifact_facts" f WHERE f."artifact_id" = a."id" AND f."user_id" = c."owner_id" AND ${PUBLIC_OPEN_SQL}
            AND ${countedPerson(Prisma.sql`f."user_id"`, Prisma.sql`a."owner_id"`, Prisma.sql`f."occurred_at"`)})) AS copies,
      0 AS before
    FROM "artifacts" a WHERE a."id" = ANY(${pages}::text[])
    UNION ALL
    SELECT 'brick_template', t."id",
      (SELECT min(s."counted_at") FROM "brick_template_stars" s JOIN "users" u ON u."id" = s."user_id" AND NOT u."is_guest"
        WHERE s."template_id" = t."id" AND s."user_id" IS DISTINCT FROM t."maker_id"),
      ${starCount('brick_template', Prisma.sql`t."id"`, Prisma.sql`t."maker_id"`)},
      ${madeCount(Prisma.sql`t."id"`, Prisma.sql`t."maker_id"`)},
      0,
      (SELECT count(DISTINCT b."owner_id")::int FROM "brick_template_uses" bu JOIN "bots" b ON b."id" = bu."bot_id"
        WHERE bu."template_id" = t."id" AND bu."created_at" < ${since}::timestamp(3) AND b."owner_id" IS DISTINCT FROM t."maker_id")
    FROM "brick_templates" t WHERE t."id" = ANY(${templates}::text[])`);
}

/** Whether each person may be told now, and where their day began: by their own time zone when one is known. */
async function clocksOf(userIds: string[], now: Date): Promise<(userId: string) => Clock> {
  const rows = await prisma.dailyPublisher.findMany({ where: { userId: { in: userIds } }, select: { userId: true, timeZone: true } });
  const zones = new Map(rows.filter((row) => isTimeZone(row.timeZone)).map((row) => [row.userId, row.timeZone]));
  return (userId) => {
    const timeZone = zones.get(userId);
    if (!timeZone) return { open: now.getUTCHours() >= NEWS_FROM_HOUR, today: startOfDay(now) };
    const local = localParts(now.getTime(), timeZone);
    return {
      open: local.hour >= NEWS_LOCAL_HOURS.from && local.hour < NEWS_LOCAL_HOURS.until,
      today: new Date(zonedToUtc(local.year, local.month, local.day, 0, 0, timeZone)),
      timeZone,
    };
  };
}

/** Each person's own Brick to hear it from: the one they got by themselves, else their oldest that is on. */
async function bricksOf(userIds: string[]): Promise<Map<string, Brick>> {
  const rows = await prisma.$queryRaw<Brick[]>(Prisma.sql`
    SELECT DISTINCT ON (u."id") u."id" AS "userId", b."id" AS "brickId", u."uuid", u."matrix_chat_id" AS "matrixUserId"
    FROM "users" u
    JOIN "bots" b ON b."owner_id" = u."id" AND b."enabled" AND b."deleted_at" IS NULL AND b."room_id" IS NULL
    LEFT JOIN "default_bricks" d ON d."bot_id" = b."id"
    WHERE u."id" = ANY(${userIds}::text[]) AND NOT u."is_guest" AND u."matrix_chat_id" IS NOT NULL AND u."matrix_chat_id" <> ''
    ORDER BY u."id", (d."bot_id" IS NULL), b."created_at", b."id"`);
  return new Map(rows.map((row) => [row.userId, row]));
}

type Candidate = { item: Subject; stored: string; alsoUsed: string[] };
/** What a person's work has to show: the counts, what is in Trending, and what was said or used already. */
type Facts = { counts: Map<string, Counts>; trending: Set<string>; said: Set<string> };

const countsFor = (facts: Facts, item: Subject) => facts.counts.get(`${item.kind}:${item.subjectId}`);
const unsaid = (facts: Facts, item: Subject, stored: string) => !facts.said.has(keyOf(item.kind, item.subjectId, stored));
const wordOf = (item: Subject) => (item.kind === 'artifact' ? 'people' : 'made');

/** News that can never be said now: a first star on work with five stars, and a template's milestones from before counting. */
function spent(facts: Facts, item: Subject): string[] {
  const counts = countsFor(facts, item);
  if (!counts) return [];
  const old = MILESTONES.filter((milestone) => counts.before >= milestone).map((milestone) => `made_${milestone}`);
  return [...(counts.stars >= NUMBER_FROM ? ['first_star'] : []), ...old].filter((stored) => unsaid(facts, item, stored));
}

/** The one piece of news to tell a person now, from all their work: entering Trending passes, so it goes first. */
function pick(items: Subject[], facts: Facts, today: Date): Candidate | undefined {
  const rising = items.find((item) => item.kind === 'artifact' && facts.trending.has(item.subjectId) && unsaid(facts, item, 'trending'));
  if (rising) return { item: rising, stored: 'trending', alsoUsed: [] };
  const starred = items.find((item) => {
    const counts = countsFor(facts, item);
    return !!counts?.firstStar && counts.firstStar < today && counts.stars < NUMBER_FROM && unsaid(facts, item, 'first_star');
  });
  if (starred) return { item: starred, stored: 'first_star', alsoUsed: [] };
  let best: (Candidate & { reached: number }) | undefined;
  for (const item of items) {
    const counts = countsFor(facts, item);
    const reached = MILESTONES.find((milestone) => (counts?.count ?? 0) >= milestone);
    const word = wordOf(item);
    if (!reached || reached <= (counts?.before ?? 0) || !unsaid(facts, item, `${word}_${reached}`) || (best && best.reached >= reached)) continue;
    const lower = MILESTONES.filter((milestone) => milestone < reached).map((milestone) => `${word}_${milestone}`);
    best = { item, stored: `${word}_${reached}`, reached, alsoUsed: lower.filter((stored) => unsaid(facts, item, stored)) };
  }
  return best;
}

/** One piece of news as the bot server is handed it. */
function notice(id: string, brick: Brick, item: Subject, stored: string, counts: Counts | undefined, since: Date, clock: Clock): GoodNews {
  const news = newsOf(stored);
  const milestone = news === 'people' || news === 'made';
  const beforeCounting = news === 'people' && item.firstListed < since;
  const reached = milestone ? milestoneOf(stored) : 0;
  // Today's copies, said only while they fit inside the milestone: "25 people. 40 of them" is not a sentence
  const copies = news === 'people' && counts && counts.copies >= NUMBER_FROM && counts.copies <= reached ? counts.copies : undefined;
  return {
    id,
    brickId: brick.brickId,
    userId: brick.uuid,
    matrixUserId: brick.matrixUserId,
    news,
    title: item.title,
    ...(milestone ? { count: reached } : {}),
    ...(copies === undefined ? {} : { copies }),
    ...(beforeCounting ? { since: since.toISOString(), ...(clock.timeZone ? { timeZone: clock.timeZone } : {}) } : {}),
  };
}

/** What was handed out and not confirmed, again. What can no longer be said (gone from Discover, no Brick, no longer true) is closed. */
async function handedAgain(all: Ranked[], trending: Set<string>, since: Date, now: Date): Promise<GoodNews[]> {
  const open = await prisma.discoverNews.findMany({
    where: { toldAt: null, claimedAt: { lte: new Date(now.getTime() - HOUR) } },
    orderBy: { claimedAt: 'asc' },
    take: BATCH,
  });
  if (!open.length) return [];
  const userIds = open.map((row) => row.userId);
  const [bricks, clockOf] = await Promise.all([bricksOf(userIds), clocksOf(userIds, now)]);
  const counts = new Map((await countsOf(all.filter((item) => open.some((row) => row.subjectId === item.subjectId)), since)).map((row) => [`${row.kind}:${row.id}`, row]));
  const out: GoodNews[] = [];
  for (const row of open) {
    const item = all.find((other) => other.kind === row.kind && other.subjectId === row.subjectId && other.maker === row.userId);
    const brick = bricks.get(row.userId);
    const found = counts.get(`${row.kind}:${row.subjectId}`);
    const news = newsOf(row.news);
    const stale =
      (news === 'trending' && !trending.has(row.subjectId)) ||
      // Every star taken back (never about a zero), or five or more by now
      (news === 'first_star' && (!found?.stars || found.stars >= NUMBER_FROM)) ||
      // The count has fallen under the milestone since it was handed out
      ((news === 'people' || news === 'made') && (found?.count ?? 0) < milestoneOf(row.news));
    // A week of not getting through is given up: by then it is old news
    if (!item || !brick || stale || row.claimedAt.getTime() <= now.getTime() - WEEK) {
      await prisma.discoverNews.update({ where: { id: row.id }, data: { toldAt: now } });
      continue;
    }
    const clock = clockOf(row.userId);
    if (clock.open) out.push(notice(row.id, brick, item, row.news, found, since, clock));
  }
  return out;
}

export async function claimNews(now = new Date()): Promise<GoodNews[]> {
  const all = await rankings(now);
  const since = await countingSince(now);
  const trending = new Set(frontRows(all, now).trending.map((item) => item.subjectId));
  const again = await handedAgain(all, trending, since, now);

  const lately = await prisma.discoverNews.findMany({ where: { claimedAt: { gt: new Date(now.getTime() - WEEK) } }, select: { userId: true } });
  const quiet = new Set(lately.map((row) => row.userId));
  const due = all.filter((item) => !quiet.has(item.maker)).sort((a, b) => b.firstListed.getTime() - a.firstListed.getTime());
  if (!due.length) return again;

  const makers = [...new Set(due.map((item) => item.maker))];
  const [bricks, clockOf] = await Promise.all([bricksOf(makers), clocksOf(makers, now)]);
  const heard = due.filter((item) => bricks.has(item.maker) && clockOf(item.maker).open);
  if (!heard.length) return again;
  const facts: Facts = {
    counts: new Map((await countsOf(heard, since)).map((row) => [`${row.kind}:${row.id}`, row])),
    trending,
    said: new Set(
      (
        await prisma.discoverNews.findMany({
          where: { subjectId: { in: heard.map((item) => item.subjectId) } },
          select: { kind: true, subjectId: true, news: true },
        })
      ).map((row) => keyOf(row.kind, row.subjectId, row.news)),
    ),
  };

  // Marked as used, with a claim date long past so that it takes nobody's week
  const used = heard.flatMap((item) =>
    spent(facts, item).map((news) => ({ id: randomUUID(), userId: item.maker, kind: item.kind, subjectId: item.subjectId, news, claimedAt: new Date(0), toldAt: now })),
  );
  if (used.length) await prisma.discoverNews.createMany({ data: used, skipDuplicates: true });
  for (const row of used) facts.said.add(keyOf(row.kind, row.subjectId, row.news));

  const picked: Array<{ candidate: Candidate; brick: Brick }> = [];
  for (const brick of bricks.values()) {
    const clock = clockOf(brick.userId);
    if (!clock.open) continue;
    const candidate = pick(heard.filter((item) => item.maker === brick.userId), facts, clock.today);
    if (candidate) picked.push({ candidate, brick });
    if (picked.length === BATCH) break;
  }
  if (!picked.length) return again;

  const fresh = await prisma.$transaction(async (tx) => {
    // One claim at a time, so two askers never give one person two pieces of news in a week
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('discover_news'))`;
    const out: GoodNews[] = [];
    for (const { candidate, brick } of picked) {
      const recent = await tx.discoverNews.count({ where: { userId: brick.userId, claimedAt: { gt: new Date(now.getTime() - WEEK) } } });
      if (recent) continue;
      const { item, stored, alsoUsed } = candidate;
      const id = randomUUID();
      const row = { userId: brick.userId, kind: item.kind, subjectId: item.subjectId, claimedAt: now };
      const made = await tx.discoverNews.createMany({ data: [{ ...row, id, news: stored }], skipDuplicates: true });
      if (!made.count) continue;
      if (alsoUsed.length) {
        await tx.discoverNews.createMany({ data: alsoUsed.map((news) => ({ ...row, id: randomUUID(), news, toldAt: now })), skipDuplicates: true });
      }
      out.push(notice(id, brick, item, stored, countsFor(facts, item), since, clockOf(brick.userId)));
    }
    return out;
  });
  return [...again, ...fresh];
}

/** The news went out. False when there is no such news. */
export async function newsTold(id: string, now = new Date()): Promise<boolean> {
  await prisma.discoverNews.updateMany({ where: { id, toldAt: null }, data: { toldAt: now } });
  return (await prisma.discoverNews.count({ where: { id } })) > 0;
}

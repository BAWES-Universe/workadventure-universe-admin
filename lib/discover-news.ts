/**
 * The good news a person's Brick tells them about their own work on Discover (31 Dec 2026). The rules in one place:
 *  - At most one piece of news a week for each person.
 *  - The first star, once for each page or template, and never on the day it was given: with no name and no time.
 *  - Then milestones: 5, 25 and 100 people opened a page (Bricks made, for a template), and a page entering Trending.
 *    Each is said once. Passing 25 also uses up 5.
 *  - Never about a zero, and nothing outside the person's own chat with their Brick.
 * The bot server asks for what is due, says it, and confirms. One that is not confirmed is handed out again with the same id.
 */
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { madeCount, openedCount, rankings, startOfDay } from '@/lib/discover-counts';
import { frontRows, type Ranked } from '@/lib/discover-rank';

const HOUR = 60 * 60_000;
const WEEK = 7 * 24 * HOUR;
/** News goes out from this hour (UTC), noon in Kuwait: a fixed hour, so its arrival says nothing about when a star was given. */
export const NEWS_FROM_HOUR = 9;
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
  /** For a milestone: how many there are now (five or more, the same number everyone sees). */
  count?: number;
}

type Subject = Pick<Ranked, 'kind' | 'subjectId' | 'maker' | 'title'>;
type Counts = { kind: string; id: string; starred: boolean; count: number };
type Brick = { userId: string; brickId: string; uuid: string; matrixUserId: string };

const keyOf = (kind: string, subjectId: string, news: string) => `${kind}:${subjectId}:${news}`;
const newsOf = (stored: string): NewsKind => (stored.startsWith('people_') ? 'people' : stored.startsWith('made_') ? 'made' : (stored as NewsKind));

/** Whether each has a star given before today, and how many opened it (or made a Brick from it). */
async function countsOf(items: Subject[], now: Date): Promise<Counts[]> {
  const pages = items.filter((item) => item.kind === 'artifact').map((item) => item.subjectId);
  const templates = items.filter((item) => item.kind === 'brick_template').map((item) => item.subjectId);
  const today = startOfDay(now);
  return prisma.$queryRaw<Counts[]>(Prisma.sql`
    SELECT 'artifact' AS kind, a."id",
      EXISTS (SELECT 1 FROM "artifact_stars" s JOIN "users" u ON u."id" = s."user_id" AND NOT u."is_guest"
        WHERE s."artifact_id" = a."id" AND s."counted_at" < ${today}::timestamp(3) AND s."user_id" IS DISTINCT FROM a."owner_id") AS starred,
      ${openedCount(Prisma.sql`a."id"`, Prisma.sql`a."owner_id"`)} AS count
    FROM "artifacts" a WHERE a."id" = ANY(${pages}::text[])
    UNION ALL
    SELECT 'brick_template', t."id",
      EXISTS (SELECT 1 FROM "brick_template_stars" s JOIN "users" u ON u."id" = s."user_id" AND NOT u."is_guest"
        WHERE s."template_id" = t."id" AND s."counted_at" < ${today}::timestamp(3) AND s."user_id" IS DISTINCT FROM t."maker_id"),
      ${madeCount(Prisma.sql`t."id"`, Prisma.sql`t."maker_id"`)}
    FROM "brick_templates" t WHERE t."id" = ANY(${templates}::text[])`);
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

type Candidate = { item: Subject; stored: string; count?: number; alsoUsed: string[] };

/** The one piece of news to tell a person now, from all their work: entering Trending passes, so it goes first. */
function pick(items: Subject[], counts: Map<string, Counts>, trending: Set<string>, said: Set<string>): Candidate | undefined {
  const unsaid = (item: Subject, stored: string) => !said.has(keyOf(item.kind, item.subjectId, stored));
  const rising = items.find((item) => item.kind === 'artifact' && trending.has(item.subjectId) && unsaid(item, 'trending'));
  if (rising) return { item: rising, stored: 'trending', alsoUsed: [] };
  const starred = items.find((item) => counts.get(`${item.kind}:${item.subjectId}`)?.starred && unsaid(item, 'first_star'));
  if (starred) return { item: starred, stored: 'first_star', alsoUsed: [] };
  let best: (Candidate & { reached: number }) | undefined;
  for (const item of items) {
    const count = counts.get(`${item.kind}:${item.subjectId}`)?.count ?? 0;
    const reached = MILESTONES.find((milestone) => count >= milestone);
    const word = item.kind === 'artifact' ? 'people' : 'made';
    if (!reached || !unsaid(item, `${word}_${reached}`) || (best && best.reached >= reached)) continue;
    const lower = MILESTONES.filter((milestone) => milestone < reached).map((milestone) => `${word}_${milestone}`);
    best = { item, stored: `${word}_${reached}`, count, reached, alsoUsed: lower.filter((stored) => unsaid(item, stored)) };
  }
  return best;
}

/** What was handed out and not confirmed, again. What can no longer be said (gone from Discover, no Brick) is closed. */
async function handedAgain(all: Ranked[], now: Date): Promise<GoodNews[]> {
  const open = await prisma.discoverNews.findMany({
    where: { toldAt: null, claimedAt: { lte: new Date(now.getTime() - HOUR) } },
    orderBy: { claimedAt: 'asc' },
    take: BATCH,
  });
  if (!open.length) return [];
  const bricks = await bricksOf(open.map((row) => row.userId));
  const counts = new Map((await countsOf(all.filter((item) => open.some((row) => row.subjectId === item.subjectId)), now)).map((row) => [`${row.kind}:${row.id}`, row]));
  const out: GoodNews[] = [];
  for (const row of open) {
    const item = all.find((other) => other.kind === row.kind && other.subjectId === row.subjectId && other.maker === row.userId);
    const brick = bricks.get(row.userId);
    // A week of not getting through is given up: by then it is old news
    if (!item || !brick || row.claimedAt.getTime() <= now.getTime() - WEEK) {
      await prisma.discoverNews.update({ where: { id: row.id }, data: { toldAt: now } });
      continue;
    }
    const news = newsOf(row.news);
    const count = counts.get(`${row.kind}:${row.subjectId}`)?.count;
    out.push({
      id: row.id,
      brickId: brick.brickId,
      userId: brick.uuid,
      matrixUserId: brick.matrixUserId,
      news,
      title: item.title,
      ...(news === 'people' || news === 'made' ? { count } : {}),
    });
  }
  return out;
}

export async function claimNews(now = new Date()): Promise<GoodNews[]> {
  if (now.getUTCHours() < NEWS_FROM_HOUR) return [];
  const all = await rankings(now);
  const again = await handedAgain(all, now);

  const lately = await prisma.discoverNews.findMany({ where: { claimedAt: { gt: new Date(now.getTime() - WEEK) } }, select: { userId: true } });
  const quiet = new Set(lately.map((row) => row.userId));
  const due = all.filter((item) => !quiet.has(item.maker)).sort((a, b) => b.firstListed.getTime() - a.firstListed.getTime());
  if (!due.length) return again;

  const bricks = await bricksOf([...new Set(due.map((item) => item.maker))]);
  const heard = due.filter((item) => bricks.has(item.maker));
  if (!heard.length) return again;
  const counts = new Map((await countsOf(heard, now)).map((row) => [`${row.kind}:${row.id}`, row]));
  const trending = new Set(frontRows(all, now).trending.map((item) => item.subjectId));
  const said = new Set(
    (
      await prisma.discoverNews.findMany({
        where: { subjectId: { in: heard.map((item) => item.subjectId) } },
        select: { kind: true, subjectId: true, news: true },
      })
    ).map((row) => keyOf(row.kind, row.subjectId, row.news)),
  );

  const picked: Array<{ candidate: Candidate; brick: Brick }> = [];
  for (const brick of bricks.values()) {
    const candidate = pick(heard.filter((item) => item.maker === brick.userId), counts, trending, said);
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
      const { item, stored, count, alsoUsed } = candidate;
      const id = randomUUID();
      const row = { userId: brick.userId, kind: item.kind, subjectId: item.subjectId, claimedAt: now };
      const made = await tx.discoverNews.createMany({ data: [{ ...row, id, news: stored }], skipDuplicates: true });
      if (!made.count) continue;
      if (alsoUsed.length) {
        await tx.discoverNews.createMany({ data: alsoUsed.map((news) => ({ ...row, id: randomUUID(), news, toldAt: now })), skipDuplicates: true });
      }
      out.push({
        id,
        brickId: brick.brickId,
        userId: brick.uuid,
        matrixUserId: brick.matrixUserId,
        news: newsOf(stored),
        title: item.title,
        ...(count === undefined ? {} : { count }),
      });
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

import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { discoverListingSql } from '@/lib/discover';
import { CHOSEN_TAGS_SQL } from '@/lib/discover-shelves';
import { isNew, priorWeeks, shownNumber, type Ranked } from '@/lib/discover-rank';

/**
 * Stars and people who opened it (31 Dec 2026). The rules in one place:
 *  - A star counts once per account, never the maker's own, only while it is a public one (counted_at), and is read from the star
 *    tables, so taking it back takes it out of the count.
 *  - "People who opened it" are different accounts, one each across versions, from openings that appeared on screen (a verified
 *    render) of a page on Discover at that moment and not opened from a chat (artifact_facts.public_open). No guests, no maker,
 *    no account under a week old at the time.
 *  - "Bricks made" from a template are different accounts, never the maker's own.
 *  - Nothing below five is sent, and only what is On Discover now has numbers. Nobody is ever named.
 */

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;
type Ref = { kind: string; subjectId: string };
export type Numbers = {
  stars?: number;
  opened?: number;
  made?: number;
  isNew: boolean;
  /** The viewer's own work: the game offers them no star to give. */
  own: boolean;
  /** The viewer's star is in the count. False for a private one, which "Star" then makes public. */
  starCounted: boolean;
};

const keyOf = (ref: Ref) => `${ref.kind}:${ref.subjectId}`;

/** A person whose use may count at `at`: a real account that was a week old then, and not the maker. */
export const countedPerson = (user: Prisma.Sql, maker: Prisma.Sql, at: Prisma.Sql) => Prisma.sql`(${user} IS DISTINCT FROM ${maker}
  AND EXISTS (SELECT 1 FROM "users" counted WHERE counted."id" = ${user} AND NOT counted."is_guest" AND counted."created_at" <= ${at} - INTERVAL '7 days'))`;

/** An opening that may count its person (alias f); countedPerson still applies. */
export const PUBLIC_OPEN_SQL = Prisma.sql`f."action" = 'open' AND f."public_open" AND f."verified_rendered_at" IS NOT NULL AND f."user_id" IS NOT NULL`;

const member = (user: Prisma.Sql) => Prisma.sql`EXISTS (SELECT 1 FROM "users" keeper WHERE keeper."id" = ${user} AND NOT keeper."is_guest")`;

/** Public stars of one page or template (aliases: the subject id and its maker). */
export const starCount = (kind: string, id: Prisma.Sql, maker: Prisma.Sql) =>
  kind === 'artifact'
    ? Prisma.sql`(SELECT count(*)::int FROM "artifact_stars" s WHERE s."artifact_id" = ${id} AND s."counted_at" IS NOT NULL
        AND s."user_id" IS DISTINCT FROM ${maker} AND ${member(Prisma.sql`s."user_id"`)})`
    : Prisma.sql`(SELECT count(*)::int FROM "brick_template_stars" s WHERE s."template_id" = ${id} AND s."counted_at" IS NOT NULL
        AND s."user_id" IS DISTINCT FROM ${maker} AND ${member(Prisma.sql`s."user_id"`)})`;

/** Different accounts that opened a page, ever. */
export const openedCount = (id: Prisma.Sql, maker: Prisma.Sql) => Prisma.sql`(SELECT count(DISTINCT f."user_id")::int FROM "artifact_facts" f
  WHERE f."artifact_id" = ${id} AND ${PUBLIC_OPEN_SQL} AND ${countedPerson(Prisma.sql`f."user_id"`, maker, Prisma.sql`f."occurred_at"`)})`;

/** Different accounts that made a Brick from a template. */
export const madeCount = (id: Prisma.Sql, maker: Prisma.Sql) => Prisma.sql`(SELECT count(DISTINCT b."owner_id")::int FROM "brick_template_uses" bu
  JOIN "bots" b ON b."id" = bu."bot_id" WHERE bu."template_id" = ${id} AND b."owner_id" IS DISTINCT FROM ${maker} AND ${member(Prisma.sql`b."owner_id"`)})`;

/**
 * The numbers beside each card, for this viewer. Only what is On Discover now has public numbers; a save of something that left
 * keeps the viewer's own two facts and nothing about anyone else.
 */
export async function withNumbers<T extends Ref>(items: T[], userId: string | null, db: Reader = prisma, now = new Date()): Promise<(T & Numbers)[]> {
  if (!items.length) return [];
  const ids = (kind: string) => items.filter((item) => item.kind === kind).map((item) => item.subjectId);
  const pages = ids('artifact');
  const templates = ids('brick_template');
  const rows = await db.$queryRaw<
    Array<{ kind: string; subjectId: string; own: boolean; starCounted: boolean; listed: boolean; first: Date | null; stars: number; opened: number; made: number }>
  >(Prisma.sql`
    WITH listed AS (
      SELECT i."artifact_id", i."brick_template_id", i."id" AS item ${discoverListingSql(now)}
        AND (i."artifact_id" = ANY(${pages}::text[]) OR i."brick_template_id" = ANY(${templates}::text[]))
    ), first AS (
      SELECT listed."artifact_id", listed."brick_template_id", min(x."listed_at") AS at
      FROM listed JOIN "discover_listings" x ON x."item_id" = listed.item
      GROUP BY 1, 2
    )
    SELECT 'artifact' AS kind, a."id" AS "subjectId", COALESCE(a."owner_id" = ${userId}, FALSE) AS own,
      EXISTS (SELECT 1 FROM "artifact_stars" mine WHERE mine."artifact_id" = a."id" AND mine."user_id" = ${userId} AND mine."counted_at" IS NOT NULL) AS "starCounted",
      first.at IS NOT NULL AS listed, first.at AS first,
      CASE WHEN first.at IS NULL THEN 0 ELSE ${starCount('artifact', Prisma.sql`a."id"`, Prisma.sql`a."owner_id"`)} END AS stars,
      CASE WHEN first.at IS NULL THEN 0 ELSE ${openedCount(Prisma.sql`a."id"`, Prisma.sql`a."owner_id"`)} END AS opened,
      0 AS made
    FROM "artifacts" a LEFT JOIN first ON first."artifact_id" = a."id"
    WHERE a."id" = ANY(${pages}::text[])
    UNION ALL
    SELECT 'brick_template', t."id", COALESCE(t."maker_id" = ${userId}, FALSE),
      EXISTS (SELECT 1 FROM "brick_template_stars" mine WHERE mine."template_id" = t."id" AND mine."user_id" = ${userId} AND mine."counted_at" IS NOT NULL),
      first.at IS NOT NULL, first.at,
      CASE WHEN first.at IS NULL THEN 0 ELSE ${starCount('brick_template', Prisma.sql`t."id"`, Prisma.sql`t."maker_id"`)} END,
      0,
      CASE WHEN first.at IS NULL THEN 0 ELSE ${madeCount(Prisma.sql`t."id"`, Prisma.sql`t."maker_id"`)} END
    FROM "brick_templates" t LEFT JOIN first ON first."brick_template_id" = t."id"
    WHERE t."id" = ANY(${templates}::text[])`);
  const found = new Map(rows.map((row) => [keyOf(row), row]));
  return items.map((item) => {
    const row = found.get(keyOf(item));
    const numbers: Numbers = { isNew: !!row?.first && isNew(row.first, now), own: !!row?.own, starCounted: !!row?.starCounted };
    if (row?.listed) {
      const stars = shownNumber(row.stars);
      const opened = shownNumber(row.opened);
      const made = shownNumber(row.made);
      if (stars !== undefined) numbers.stars = stars;
      if (opened !== undefined) numbers.opened = opened;
      if (made !== undefined) numbers.made = made;
    }
    return { ...item, ...numbers };
  });
}

/** The start of today (UTC): rows and places are worked out over whole days, so they move once a day. */
export const startOfDay = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

/** How long one read is shared by everyone who asks this process: the ranking, and the day counting began. Tests set 0. */
export const share = { rankingsMs: 60_000, sinceMs: 60 * 60_000 };

let began: { at: Date; until: number } | undefined;

/** When openings began to be counted: nothing before it says how many people opened anything. Now, while there is no opening yet. */
export async function countingSince(now = new Date(), db: Reader = prisma): Promise<Date> {
  if (began && began.until > Date.now()) return began.at;
  const [row] = await db.$queryRaw<{ at: Date | null }[]>(Prisma.sql`SELECT min("occurred_at") AS at FROM "artifact_facts" WHERE "public_open" IS NOT NULL`);
  if (!row?.at) return now;
  began = { at: row.at, until: Date.now() + share.sinceMs };
  return row.at;
}

let kept: { day: number; until: number; read: Promise<Ranked[]> } | undefined;

/**
 * The ranking, read once and shared for a minute: its signals move once a day, and it is asked for on every opening. Whoever
 * reads a card from it reads the listing again, so something withdrawn still disappears at once.
 */
export function sharedRankings(now = new Date()): Promise<Ranked[]> {
  const day = startOfDay(now).getTime();
  if (kept && kept.day === day && kept.until > Date.now()) return kept.read;
  const read = rankings(now);
  const mine = { day, until: Date.now() + share.rankingsMs, read };
  kept = mine;
  // A read that failed is not shared
  read.catch(() => {
    if (kept === mine) kept = undefined;
  });
  return read;
}

/**
 * Everything On Discover with what Trending, Popular and places are judged by. A person counts once, at their strongest signal:
 * a copy or a Brick made (4), a star (3), an opening (1).
 */
export async function rankings(now = new Date(), db: Reader = prisma): Promise<Ranked[]> {
  const end = startOfDay(now);
  const counted = priorWeeks(await countingSince(now, db), end);
  const rows = await db.$queryRaw<Ranked[]>(Prisma.sql`
    WITH listed AS (
      SELECT CASE WHEN a."id" IS NULL THEN 'brick_template' ELSE 'artifact' END AS kind, COALESCE(a."id", t."id") AS "subjectId",
        l."id" AS "listingId", COALESCE(a."owner_id", t."maker_id") AS maker, sh."id" AS "shelfId", sh2."id" AS "secondShelfId",
        ${CHOSEN_TAGS_SQL} AS tags, l."shown_title" AS title, COALESCE(a."copy_ancestors"[1], a."copied_from_id", a."id", t."id") AS family,
        l."listed_at" AS "listedAt", (SELECT min(x."listed_at") FROM "discover_listings" x WHERE x."item_id" = i."id") AS "firstListed"
      ${discoverListingSql(now)}
    ), signals AS (
      SELECT l."subjectId", l.maker, f."user_id" AS person, f."occurred_at" AS at, 1 AS weight
        FROM listed l JOIN "artifact_facts" f ON f."artifact_id" = l."subjectId" WHERE l.kind = 'artifact' AND ${PUBLIC_OPEN_SQL}
      UNION ALL
      SELECT l."subjectId", l.maker, s."user_id", s."counted_at", 3
        FROM listed l JOIN "artifact_stars" s ON s."artifact_id" = l."subjectId" WHERE l.kind = 'artifact' AND s."counted_at" IS NOT NULL
      UNION ALL
      SELECT l."subjectId", l.maker, c."owner_id", c."created_at", 4
        FROM listed l JOIN "artifacts" c ON c."copied_from_id" = l."subjectId" WHERE l.kind = 'artifact' AND c."owner_id" IS NOT NULL
      UNION ALL
      SELECT l."subjectId", l.maker, s."user_id", s."counted_at", 3
        FROM listed l JOIN "brick_template_stars" s ON s."template_id" = l."subjectId" WHERE l.kind = 'brick_template' AND s."counted_at" IS NOT NULL
      UNION ALL
      SELECT l."subjectId", l.maker, b."owner_id", bu."created_at", 4
        FROM listed l JOIN "brick_template_uses" bu ON bu."template_id" = l."subjectId" JOIN "bots" b ON b."id" = bu."bot_id"
        WHERE l.kind = 'brick_template' AND b."owner_id" IS NOT NULL
    ), counted AS (
      SELECT s."subjectId", s.person, s.weight, floor(extract(epoch FROM (${end}::timestamp(3) - s.at)) / 604800)::int AS week
      FROM signals s
      WHERE s.at < ${end}::timestamp(3) AND s.at >= ${end}::timestamp(3) - INTERVAL '30 days'
        AND ${countedPerson(Prisma.sql`s.person`, Prisma.sql`s.maker`, Prisma.sql`s.at`)}
    ), month AS (
      SELECT "subjectId", count(*)::int AS people, sum(weight)::int AS score
      FROM (SELECT "subjectId", person, max(weight) AS weight FROM counted GROUP BY 1, 2) one GROUP BY 1
    ), weeks AS (
      SELECT "subjectId", count(*) FILTER (WHERE week = 0)::int AS people, COALESCE(sum(weight) FILTER (WHERE week = 0), 0)::int AS score,
        (COALESCE(sum(weight) FILTER (WHERE week BETWEEN 1 AND 3), 0) / ${counted}::float8)::float8 AS prior
      FROM (SELECT "subjectId", week, person, max(weight) AS weight FROM counted GROUP BY 1, 2, 3) one GROUP BY 1
    )
    SELECT l.kind, l."subjectId", l."listingId", l.maker, l."shelfId", l."secondShelfId", l.tags, l.title, l.family, l."listedAt", l."firstListed",
      COALESCE(month.people, 0) AS "people30", COALESCE(month.score, 0) AS "score30",
      COALESCE(weeks.people, 0) AS "people7", COALESCE(weeks.score, 0) AS "score7", COALESCE(weeks.prior, 0)::float8 AS prior
    FROM listed l
    LEFT JOIN month ON month."subjectId" = l."subjectId"
    LEFT JOIN weeks ON weeks."subjectId" = l."subjectId"`);
  return rows;
}

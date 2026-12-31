/**
 * A maker's own numbers (31 Dec 2026), for the maker only. The same counting rules as the public numbers, and the same "from five":
 * an exact small number can tell who looked. Never a name, and nothing about others below the middle.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { countedPerson, madeCount, openedCount, PUBLIC_OPEN_SQL, rankings, starCount } from '@/lib/discover-counts';
import { cardsOf } from '@/lib/discover-browse';
import { listShelves } from '@/lib/discover-shelves';
import { aheadOf, frontRows, placeOf, shownNumber } from '@/lib/discover-rank';

const WEEK = 7 * 24 * 60 * 60_000;
/** This week and the four before it. */
const WEEKS = 5;

export async function makerStats(userId: string, now = new Date()) {
  const all = await rankings(now);
  const mine = all.filter((item) => item.maker === userId).sort((a, b) => b.firstListed.getTime() - a.firstListed.getTime());
  if (!mine.length) return { items: [] };
  const pages = mine.filter((item) => item.kind === 'artifact').map((item) => item.subjectId);
  const templates = mine.filter((item) => item.kind === 'brick_template').map((item) => item.subjectId);
  const maker = Prisma.sql`${userId}`;

  const totals = await prisma.$queryRaw<{ id: string; stars: number; opened: number; copies: number; made: number }[]>(Prisma.sql`
    SELECT a."id", ${starCount('artifact', Prisma.sql`a."id"`, maker)} AS stars, ${openedCount(Prisma.sql`a."id"`, maker)} AS opened,
      (SELECT count(DISTINCT c."owner_id")::int FROM "artifacts" c WHERE c."copied_from_id" = a."id" AND c."owner_id" IS DISTINCT FROM ${userId}) AS copies,
      0 AS made
    FROM "artifacts" a WHERE a."id" = ANY(${pages}::text[])
    UNION ALL
    SELECT t."id", ${starCount('brick_template', Prisma.sql`t."id"`, maker)}, 0, 0, ${madeCount(Prisma.sql`t."id"`, maker)}
    FROM "brick_templates" t WHERE t."id" = ANY(${templates}::text[])`);

  // Week 0 is the last seven days up to this moment, week 4 the oldest
  const weekly = pages.length
    ? await prisma.$queryRaw<{ id: string; week: number; people: number }[]>(Prisma.sql`
        SELECT f."artifact_id" AS id, floor(extract(epoch FROM (${now}::timestamp(3) - f."occurred_at")) / ${WEEK / 1000})::int AS week,
          count(DISTINCT f."user_id")::int AS people
        FROM "artifact_facts" f
        WHERE f."artifact_id" = ANY(${pages}::text[]) AND ${PUBLIC_OPEN_SQL}
          AND f."occurred_at" <= ${now}::timestamp(3) AND f."occurred_at" > ${now}::timestamp(3) - INTERVAL '35 days'
          AND ${countedPerson(Prisma.sql`f."user_id"`, maker, Prisma.sql`f."occurred_at"`)}
        GROUP BY 1, 2`)
    : [];

  const fresh = new Set(frontRows(all, now).fresh.map((item) => item.subjectId));
  const shelves = new Map((await listShelves()).map((shelf) => [shelf.id, shelf.label]));
  const cards = new Map((await cardsOf(mine.map((item) => item.listingId), userId)).map((card) => [card.listingId, card]));

  const items = mine.flatMap((item) => {
    const card = cards.get(item.listingId);
    const total = totals.find((row) => row.id === item.subjectId);
    if (!card || !total) return [];
    const template = item.kind === 'brick_template';
    const people = (week: number) => weekly.find((row) => row.id === item.subjectId && row.week === week)?.people ?? 0;
    // Oldest first, as they are drawn
    const counts = Array.from({ length: WEEKS }, (_, i) => people(WEEKS - 1 - i));
    const age = now.getTime() - item.firstListed.getTime();
    // The usual week is the earlier whole weeks it has been on Discover
    const earlier = counts.slice(0, -1).filter((_, i) => (WEEKS - 1 - i + 1) * WEEK <= age);
    const usual = earlier.length ? shownNumber(Math.floor(earlier.reduce((sum, n) => sum + n, 0) / earlier.length)) : undefined;
    const thisWeek = counts[WEEKS - 1];
    const place = template ? undefined : placeOf(all, item.subjectId);
    const ahead = template ? undefined : aheadOf(all, item.subjectId, now);
    const stars = shownNumber(total.stars);
    const opened = shownNumber(total.opened);
    const copies = shownNumber(total.copies);
    const made = shownNumber(total.made);
    return [
      {
        card,
        // Nobody at all is safe to say: it points at no one
        nobody: (template ? total.made : total.opened) === 0,
        ...(stars === undefined ? {} : { stars }),
        ...(opened === undefined ? {} : { opened }),
        ...(copies === undefined ? {} : { copies }),
        ...(made === undefined ? {} : { made }),
        // A week nobody can be picked out of: its number, or nothing
        ...(template
          ? {}
          : {
              weeks: counts.map((count, i) => ({
                start: new Date(now.getTime() - (WEEKS - i) * WEEK).toISOString(),
                ...(shownNumber(count) === undefined ? {} : { people: count }),
              })),
            }),
        ...(usual === undefined ? {} : { usual, better: thisWeek > usual }),
        ...(ahead && shelves.has(ahead.shelfId) ? { ahead: { tenths: ahead.tenths, label: shelves.get(ahead.shelfId)! } } : {}),
        ...(place && shelves.has(place.shelfId) ? { place: { rank: place.rank, shelfId: place.shelfId, label: shelves.get(place.shelfId)! } } : {}),
        ...(fresh.has(item.subjectId) ? { fresh: true } : {}),
      },
    ];
  });
  return { items };
}

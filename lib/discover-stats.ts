/**
 * A maker's own numbers (31 Dec 2026), for the maker only. The same counting rules as the public numbers, and the same "from five":
 * an exact small number can tell who looked. Never a name, and nothing about others below the middle.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { countedPerson, countingSince, madeCount, openedCount, PUBLIC_OPEN_SQL, sharedRankings, starCount } from '@/lib/discover-counts';
import { cardsOf } from '@/lib/discover-browse';
import { listShelves } from '@/lib/discover-shelves';
import { frontRows, shownNumber, standings, usualWeek } from '@/lib/discover-rank';

const WEEK = 7 * 24 * 60 * 60_000;
/** This week and the four before it. */
const WEEKS = 5;

export async function makerStats(userId: string, now = new Date()) {
  const all = await sharedRankings(now);
  const mine = all.filter((item) => item.maker === userId).sort((a, b) => b.firstListed.getTime() - a.firstListed.getTime());
  if (!mine.length) return { items: [] };
  const pages = mine.filter((item) => item.kind === 'artifact').map((item) => item.subjectId);
  const templates = mine.filter((item) => item.kind === 'brick_template').map((item) => item.subjectId);
  const maker = Prisma.sql`${userId}`;
  const since = await countingSince(now);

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

  // Pages anyone but the maker ever had on screen: from a chat, as a guest and before counting all count here
  const seen = pages.length
    ? await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT a."id" FROM "artifacts" a WHERE a."id" = ANY(${pages}::text[])
          AND (EXISTS (SELECT 1 FROM "artifact_renders" r WHERE r."artifact_id" = a."id" AND r."last_verified_non_owner_render_at" IS NOT NULL)
            OR EXISTS (SELECT 1 FROM "artifact_facts" f WHERE f."artifact_id" = a."id"
              AND (f."anonymous_rendered_at" IS NOT NULL OR (f."verified_rendered_at" IS NOT NULL AND f."user_id" IS DISTINCT FROM ${userId}))))`)
    : [];

  const fresh = new Set(frontRows(all, now).fresh.map((item) => item.subjectId));
  const { placeOf, aheadOf } = standings(all, now);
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
    const average = usualWeek(counts, item.firstListed, since, now);
    const usual = average === undefined ? undefined : shownNumber(average);
    const thisWeek = counts[WEEKS - 1];
    const place = template ? undefined : placeOf(item.subjectId);
    const ahead = template ? undefined : aheadOf(item.subjectId);
    const stars = shownNumber(total.stars);
    const opened = shownNumber(total.opened);
    const copies = shownNumber(total.copies);
    const made = shownNumber(total.made);
    return [
      {
        card,
        // Nobody at all is safe to say: it points at no one
        nobody: template ? total.made === 0 : !seen.some((row) => row.id === item.subjectId),
        // Listed before counting began and still under five: "fewer than 5" would not be true of it, so say since when
        ...(!template && opened === undefined && item.firstListed < since ? { since: since.toISOString() } : {}),
        ...(stars === undefined ? {} : { stars }),
        ...(opened === undefined ? {} : { opened }),
        ...(copies === undefined ? {} : { copies }),
        ...(made === undefined ? {} : { made }),
        // A week nobody can be picked out of: its number, or nothing
        ...(template
          ? {}
          : {
              // A week that ended before counting began is left out, not drawn as a quiet one
              weeks: counts.flatMap((count, i) => {
                const start = now.getTime() - (WEEKS - i) * WEEK;
                if (start + WEEK <= since.getTime()) return [];
                return [{ start: new Date(start).toISOString(), ...(shownNumber(count) === undefined ? {} : { people: count }) }];
              }),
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

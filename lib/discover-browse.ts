import { listedMedia, type ListingMedia, type PublicMedia } from './listing-previews';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import type { ArtifactKind } from '@/lib/artifacts';
import { discoverListingSql, listOnDiscover, shelfClause, type ItemRef, type ListedItem, type ListOptions } from '@/lib/discover';
import { notFound } from '@/lib/discover-http';
import { namesOnPages, personFields } from '@/lib/discover-credit';
import { CHOSEN_TAGS_SQL, listShelves } from '@/lib/discover-shelves';
import { TAG_SLUGS, tagCatalogue } from '@/lib/discover-tags';
import { sharedRankings, withNumbers } from '@/lib/discover-counts';
import { frontRows, placeOf, sorted, type Language, type Ranked, type Sort } from '@/lib/discover-rank';

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;
export type Target = { kind: ItemRef['kind']; subjectId: string };
export interface DiscoverCard extends ListedItem, PublicMedia {
  title: string;
  artifactKind: ArtifactKind | null;
  makerName: string | null;
  makerHandle: string | null;
  brickName: string | null;
  starred: boolean;
}

/**
 * The categories, what is in them and the tag list. `used` and a category's `tags` count only what is listed right now, under the same
 * guard as the lists, so a chip never opens an empty list and never hints at something that is not shown.
 */
export async function playerShelves() {
  const inUse = await prisma.$queryRaw<{ shelfId: string; tags: string[] | null }[]>(Prisma.sql`
    WITH listed AS (
      SELECT sh."id" AS main, sh2."id" AS second, ${CHOSEN_TAGS_SQL} AS tags ${discoverListingSql(new Date())}
    )
    SELECT s.shelf AS "shelfId", array_agg(DISTINCT t.tag) FILTER (WHERE t.tag IS NOT NULL) AS tags
    FROM (SELECT main AS shelf, tags FROM listed UNION ALL SELECT second, tags FROM listed) s
    LEFT JOIN LATERAL unnest(s.tags) AS t(tag) ON TRUE
    WHERE s.shelf IS NOT NULL
    GROUP BY s.shelf`);
  const used = new Map(inUse.map((row) => [row.shelfId, row.tags ?? []]));
  const shelves = (await listShelves()).map(({ id, slug, label, artifactsOnly }) => ({
    id, slug, label, artifactsOnly, used: used.has(id), tags: TAG_SLUGS.filter((tag) => used.get(id)?.includes(tag)),
  }));
  return { shelves: [{ id: 'new', slug: 'new', label: { en: 'New', ar: 'جديد' }, artifactsOnly: false, used: true, tags: [] as string[] }, ...shelves], ...tagCatalogue() };
}

// O1 ships before the O2 migration. Until the maker tables exist nobody can have opted in,
// so every maker reads as anonymous. No cached handle or profile survives an opt-out.
export async function hasMakerTables(db: Reader = prisma): Promise<boolean> {
  const [row] = await db.$queryRaw<{ present: boolean }[]>(Prisma.sql`
    SELECT to_regclass('discover_makers') IS NOT NULL
       AND to_regclass('discover_collections') IS NOT NULL
       AND to_regclass('discover_collection_entries') IS NOT NULL AS present`);
  return !!row?.present;
}


const makerId = Prisma.sql`COALESCE(a."owner_id", t."maker_id")`;
const kind = Prisma.sql`CASE WHEN i."artifact_id" IS NULL THEN 'brick_template' ELSE 'artifact' END`;
const subjectId = Prisma.sql`COALESCE(i."artifact_id", i."brick_template_id")`;

// PostgreSQL simple full text gives Arabic and English the same token semantics without
// a language-specific stemmer. A literal fallback also handles a prefix or an unsegmented
// phrase. Bind the search as data and filter *before* LIMIT, never in a click/analytics URL.
// ArtifactVersion.summary is a private change request. Only templates have public descriptions.
function searchClause(search: string | undefined, name: Prisma.Sql) {
  if (!search) return Prisma.empty;
  const document = Prisma.sql`concat_ws(' ', l."shown_title", ${name}, sh."label_en", sh."label_ar", array_to_string(sh."aliases", ' '),
    sh2."label_en", sh2."label_ar", array_to_string(${CHOSEN_TAGS_SQL}, ' '),
    (SELECT tv."description" FROM "brick_template_versions" tv WHERE tv."template_id" = t."id" AND tv."number" = l."version_number"))`;
  return Prisma.sql`AND (to_tsvector('simple', ${document}) @@ plainto_tsquery('simple', ${search})
    OR strpos(lower(${document}), lower(${search})) > 0)`;
}

// A template names its maker; a page names them unless its owner turned their name off. Search reads the same name, so it never
// reaches one that is not shown.
const listedPerson = (profiles: boolean) => personFields(makerId, Prisma.sql`(a."id" IS NULL OR ${namesOnPages(Prisma.sql`a."owner_id"`)})`, profiles);

function cardFields(userId: string | null, profile: ReturnType<typeof listedPerson>) {
  const starred = !userId
    ? Prisma.sql`FALSE`
    : Prisma.sql`(
    EXISTS (SELECT 1 FROM "artifact_stars" s WHERE s."user_id" = ${userId} AND s."artifact_id" = i."artifact_id")
    OR EXISTS (SELECT 1 FROM "brick_template_stars" s WHERE s."user_id" = ${userId} AND s."template_id" = i."brick_template_id"))`;
  // A template goes by its shared version's name; a page by the Brick it was made with.
  return Prisma.sql`l."id" AS "listingId", ${kind} AS kind, ${subjectId} AS "subjectId", l."version_number" AS version,
    l."listed_at" AS "listedAt", sh."id" AS "shelfId", sh2."id" AS "secondShelfId", ${CHOSEN_TAGS_SQL} AS tags, l."shown_title" AS title, a."kind" AS "artifactKind",
    pv.pictures AS "mediaKeys", pv.choice AS pick, pv.blank AS "blankTitle", pv.line AS introduction,
    ${profile.name} AS "makerName", ${profile.handle} AS "makerHandle",
    CASE WHEN a."id" IS NULL THEN l."shown_title" ELSE a."maker_name" END AS "brickName", ${starred} AS starred`;
}

export async function discoverPage(options: ListOptions & { search?: string; format?: ArtifactKind | 'brick_template' }, userId: string | null) {
  const profile = listedPerson(await hasMakerTables());
  const picks = options.shelf === 'picks';
  const format = !options.format
    ? Prisma.empty
    : options.format === 'brick_template'
    ? Prisma.sql`AND t."id" IS NOT NULL`
    : Prisma.sql`AND a."kind" = ${options.format}`;
  const filter = Prisma.sql`${searchClause(options.search?.trim(), profile.name)}
    ${picks ? Prisma.sql`AND t."picked_at" IS NOT NULL` : Prisma.empty} ${format}`;
  const page = await listOnDiscover({ ...options, shelf: picks ? 'new' : options.shelf }, new Date(), filter);
  if (!page.items.length) return { items: [], next: page.next };
  // Even a just-selected id can already be private. Repeat the complete read guard and
  // shelf/search filter in the very statement that reads names and shown titles.
  const shelf = shelfClause({ shelf: picks ? 'new' : options.shelf, tag: options.tag });
  const now = new Date();
  const items = await prisma.$queryRaw<(DiscoverCard & ListingMedia)[]>(Prisma.sql`
    SELECT ${cardFields(userId, profile)}
    ${discoverListingSql(now)}
      AND l."id" IN (${Prisma.join(page.items.map((item) => item.listingId))})
      ${shelf} ${filter}
    ORDER BY l."listed_at" DESC, l."id" DESC`);
  return { items: await withNumbers(items.map(listedMedia), userId), next: page.next };
}

/** The cards of listings in the order given, read under the same guard: one that left in between is simply not there. */
export async function cardsOf(listingIds: string[], userId: string | null) {
  if (!listingIds.length) return [];
  const profile = listedPerson(await hasMakerTables());
  const rows = await prisma.$queryRaw<(DiscoverCard & ListingMedia)[]>(Prisma.sql`
    SELECT ${cardFields(userId, profile)}
    ${discoverListingSql(new Date())}
      AND l."id" IN (${Prisma.join(listingIds)})`);
  const found = new Map(rows.map((row) => [row.listingId, listedMedia(row)]));
  return withNumbers(listingIds.flatMap((id) => found.get(id) ?? []), userId);
}

/** Trending, Fresh finds and Popular on the front page. A row with too little to show is empty. */
export async function discoverRows(userId: string | null, language?: Language, now = new Date()) {
  const rows = frontRows(await sharedRankings(now), now, language);
  const cards = await cardsOf([...new Set(Object.values(rows).flat().map((item) => item.listingId))], userId);
  const found = new Map(cards.map((card) => [card.listingId, card]));
  const of = (row: Ranked[]) => row.flatMap((item) => found.get(item.listingId) ?? []);
  return { trending: of(rows.trending), fresh: of(rows.fresh), popular: of(rows.popular) };
}

/** A row's "See all", or a category as Popular or Trending. The cursor is how far down the list the person is. */
export async function discoverRanked(
  options: { sort: Sort; shelf: string; tag?: string; limit?: number; offset?: number; language?: Language },
  userId: string | null,
  now = new Date(),
) {
  const limit = Math.max(1, Math.min(options.limit ?? 24, 100));
  const offset = options.offset ?? 0;
  const all = sorted(await sharedRankings(now), options.sort, now, options.shelf === 'new' ? undefined : options.shelf, options.tag, options.language);
  const items = await cardsOf(all.slice(offset, offset + limit).map((item) => item.listingId), userId);
  return { items, next: all.length > offset + limit ? offset + limit : null };
}

/** "#3 in Games this week", for the open creation. Absent until its category has enough in it. */
export async function discoverPlace(subjectId: string, now = new Date()) {
  const place = placeOf(await sharedRankings(now), subjectId);
  if (!place) return undefined;
  const shelf = (await listShelves()).find((item) => item.id === place.shelfId);
  return shelf && { rank: place.rank, shelfId: shelf.id, label: shelf.label };
}

type Collection = { id: string; title: string };
export async function discoverDetail(ref: string | Target, userId: string | null, db: Reader = prisma) {
  const profiles = await hasMakerTables(db);
  const where = typeof ref === 'string' ? Prisma.sql`l."id" = ${ref}` : Prisma.sql`${kind} = ${ref.kind} AND ${subjectId} = ${ref.subjectId}`;
  const collections =
    profiles && userId
      ? Prisma.sql`(
    SELECT json_agg(json_build_object('id', c."id", 'title', c."title") ORDER BY c."title", c."id")
    FROM "discover_collections" c JOIN "discover_collection_entries" e ON e."collection_id" = c."id"
    WHERE c."owner_id" = ${userId} AND NOT c."curated" AND e."kind" = ${kind} AND e."subject_id" = ${subjectId})`
      : Prisma.sql`NULL::json`;
  const now = new Date();
  const [card] = await db.$queryRaw<Array<DiscoverCard & ListingMedia & { collections: Collection[] | null }>>(Prisma.sql`
    SELECT ${cardFields(userId, listedPerson(profiles))}, ${collections} AS collections
    ${discoverListingSql(now)}
      AND ${where}`);
  if (!card) throw notFound();
  const { collections: saved, ...item } = card;
  const [numbered] = await withNumbers([listedMedia(item)], userId, db);
  return { item: numbered, collections: saved ?? [] };
}

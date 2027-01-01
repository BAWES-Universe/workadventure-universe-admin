import { listedMedia, type ListingMedia, type PublicMedia } from './listing-previews';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import type { ArtifactKind } from '@/lib/artifacts';
import { discoverListingSql, listOnDiscover, type ItemRef, type ListedItem, type ListOptions } from '@/lib/discover';
import { notFound } from '@/lib/discover-http';
import { namesOnPages, personFields } from '@/lib/discover-credit';
import { listShelves } from '@/lib/discover-shelves';

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;
export type Target = { kind: ItemRef['kind']; subjectId: string };
export interface DiscoverCard extends ListedItem, PublicMedia {
  title: string;
  artifactKind: ArtifactKind | null;
  makerName: string | null;
  makerHandle: string | null;
  brickName: string | null;
  /** A listed Brick template's "first thing to try", for its cover. Null for artifacts and anything not listed. */
  firstThing: string | null;
  starred: boolean;
}

export async function playerShelves() {
  const shelves = (await listShelves()).map(({ id, slug, label, artifactsOnly }) => ({ id, slug, label, artifactsOnly }));
  return { shelves: [{ id: 'new', slug: 'new', label: { en: 'New', ar: 'جديد' }, artifactsOnly: false }, ...shelves] };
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
// ArtifactVersion.summary is a private change request and is never searched. A page's public words are its one-line
// description (checked with its title); a template's are its description.
function searchClause(search: string | undefined, name: Prisma.Sql) {
  if (!search) return Prisma.empty;
  const document = Prisma.sql`concat_ws(' ', l."shown_title", pv.line, ${name}, sh."label_en", sh."label_ar", array_to_string(sh."aliases", ' '),
    (SELECT tv."description" FROM "brick_template_versions" tv WHERE tv."template_id" = t."id" AND tv."number" = l."version_number"))`;
  return Prisma.sql`AND (to_tsvector('simple', ${document}) @@ plainto_tsquery('simple', ${search})
    OR strpos(lower(${document}), lower(${search})) > 0)`;
}

// A template names its maker; a page names them unless its owner turned their name off. Search reads the same name, so it never
// reaches one that is not shown.
const listedPerson = (profiles: boolean) => personFields(makerId, Prisma.sql`(a."id" IS NULL OR ${namesOnPages(Prisma.sql`a."owner_id"`)})`, profiles);

// Text of the listed version itself: the Discover check reads it with the rest of the template before a pass
// (lib/decisions/content.ts), and version rows are never edited. A Brick's look is not sent: nothing checks a picture yet.
export function coverLine(version: Prisma.Sql) {
  return Prisma.sql`(SELECT tv."first_thing" FROM "brick_template_versions" tv WHERE tv."template_id" = t."id" AND tv."number" = ${version})`;
}

function cardFields(userId: string | null, profile: ReturnType<typeof listedPerson>) {
  const starred = !userId
    ? Prisma.sql`FALSE`
    : Prisma.sql`(
    EXISTS (SELECT 1 FROM "artifact_stars" s WHERE s."user_id" = ${userId} AND s."artifact_id" = i."artifact_id")
    OR EXISTS (SELECT 1 FROM "brick_template_stars" s WHERE s."user_id" = ${userId} AND s."template_id" = i."brick_template_id"))`;
  // A template goes by its shared version's name; a page by the Brick it was made with.
  return Prisma.sql`l."id" AS "listingId", ${kind} AS kind, ${subjectId} AS "subjectId", l."version_number" AS version,
    l."listed_at" AS "listedAt", sh."id" AS "shelfId", l."shown_title" AS title, a."kind" AS "artifactKind",
    pv.pictures AS "mediaKeys", pv.choice AS pick, pv.blank AS "blankTitle", pv.line AS introduction,
    ${profile.name} AS "makerName", ${profile.handle} AS "makerHandle",
    CASE WHEN a."id" IS NULL THEN l."shown_title" ELSE a."maker_name" END AS "brickName", ${coverLine(Prisma.sql`l."version_number"`)} AS "firstThing", ${starred} AS starred`;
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
  const shelf = picks || options.shelf === 'new' ? Prisma.empty : Prisma.sql`AND sh."id" = ${options.shelf}`;
  const now = new Date();
  const items = await prisma.$queryRaw<(DiscoverCard & ListingMedia)[]>(Prisma.sql`
    SELECT ${cardFields(userId, profile)}
    ${discoverListingSql(now)}
      AND l."id" IN (${Prisma.join(page.items.map((item) => item.listingId))})
      ${shelf} ${filter}
    ORDER BY l."listed_at" DESC, l."id" DESC`);
  return { items:items.map(listedMedia), next: page.next };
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
  return { item:listedMedia(item), collections: saved ?? [] };
}

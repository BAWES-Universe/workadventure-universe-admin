import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { bannedSql, discoverListingSql, notHeldSql, type ListOptions } from '@/lib/discover';
import { CHOSEN_TAGS_SQL } from '@/lib/discover-shelves';
import { hasMakerTables, type DiscoverCard, type Target } from '@/lib/discover-browse';
import { namesOnPages, personFields } from '@/lib/discover-credit';
import { notFound } from '@/lib/discover-http';
import { withNumbers } from '@/lib/discover-counts';

// A save is private and can outlive a listing. Respect the direct opener's rules
// (artifact-service.shownTo, brick-template-use.OPEN) without inventing chat
// membership. Read the current version, never a cached title or a visitor's draft.
// LEFT JOIN on the other kind keeps the common inherited-hold guard in scope.
function accessible(kind: Target['kind'], userId: string, now: Date, subjectId?: string) {
  const page = kind === 'artifact';
  const mineOrLegacy = Prisma.sql`(a."owner_id" = ${userId} OR (a."open_scope" = 'link' AND a."follows_latest" AND a."published_version" IS NULL))`;
  const maker = page ? Prisma.sql`a."owner_id"` : Prisma.sql`t."maker_id"`;
  const key = page ? Prisma.sql`a."id"` : Prisma.sql`t."id"`;
  const target = page
    ? Prisma.sql`
    FROM "artifacts" a
    JOIN "artifact_versions" v ON v."artifact_id" = a."id"
      AND v."number" = CASE WHEN ${mineOrLegacy} THEN a."latest_version" ELSE a."published_version" END
    LEFT JOIN "discover_items" i ON i."artifact_id" = a."id"
    LEFT JOIN "brick_templates" t ON FALSE`
    : Prisma.sql`
    FROM "brick_templates" t
    JOIN "brick_template_versions" v ON v."template_id" = t."id" AND v."number" = t."current_version"
    JOIN "bots" b ON b."id" = t."bot_id" AND b."deleted_at" IS NULL
    LEFT JOIN "discover_items" i ON i."brick_template_id" = t."id"
    LEFT JOIN "artifacts" a ON FALSE`;
  const access = page
    ? Prisma.sql`(a."owner_id" = ${userId} OR a."open_scope" IN ('link', 'public'))
      AND (a."expires_at" IS NULL OR a."expires_at" > ${now})`
    : Prisma.sql`t."stopped_at" IS NULL`;
  const details = page
    ? Prisma.sql`
    CASE WHEN ${mineOrLegacy} THEN a."title" ELSE COALESCE(a."published_title", a."title") END AS title,
    a."kind" AS "artifactKind", a."maker_name" AS brick, ${namesOnPages(Prisma.sql`a."owner_id"`)} AS named`
    : Prisma.sql`
    v."name" AS title, NULL::text AS "artifactKind", NULL::text AS brick, TRUE AS named`;
  const stars = page ? Prisma.sql`"artifact_stars" s ON s."artifact_id" = a."id"` : Prisma.sql`"brick_template_stars" s ON s."template_id" = t."id"`;
  const source =
    subjectId !== undefined
      ? Prisma.sql`JOIN "users" keeper ON keeper."id" = ${userId} AND NOT keeper."is_guest"`
      : Prisma.sql`JOIN ${stars} AND s."user_id" = ${userId}`;
  const lock = page ? Prisma.sql`FOR KEY SHARE OF a, keeper` : Prisma.sql`FOR KEY SHARE OF t, keeper`;
  const select =
    subjectId !== undefined
      ? Prisma.sql`v."number" AS version`
      : Prisma.sql`
      ${kind}::text AS kind, ${key} AS "subjectId", ${maker} AS "makerId", v."number" AS version,
      ${details}, s."created_at" AS "listedAt", concat(${kind}::text, ':', ${key}) AS cursor`;
  return Prisma.sql`
    SELECT ${select}
    ${target}
    ${source}
    WHERE ${access} AND NOT ${bannedSql(maker, now)} AND ${notHeldSql()}
      ${subjectId !== undefined ? Prisma.sql`AND ${key} = ${subjectId} ${lock}` : Prisma.empty}`;
}

/**
 * Save or unsave. `counted` says which kind of star it is: true puts it in everyone's count, false makes it private again, and
 * absent (an older game, which promised "Only you see your stars.") leaves it as it is, private when new.
 */
export async function setDiscoverStar(target: Target, userId: string, starred: boolean, counted?: boolean) {
  const { kind, subjectId } = target;
  const page = kind === 'artifact';
  if (!starred) {
    // Undo is idempotent. It reveals nothing about the target, even after access was lost.
    if (page) await prisma.artifactStar.deleteMany({ where: { userId, artifactId: subjectId } });
    else await prisma.brickTemplateStar.deleteMany({ where: { userId, templateId: subjectId } });
    return { starred: false, starCounted: false };
  }
  const table = page ? Prisma.sql`"artifact_stars" ("user_id", "artifact_id")` : Prisma.sql`"brick_template_stars" ("user_id", "template_id")`;
  // An insertion and its access test share a statement. Only the first insertion counts.
  const [row] = await prisma.$queryRaw<Array<{ version: number; inserted: boolean }>>(Prisma.sql`
    WITH available AS (${accessible(kind, userId, new Date(), subjectId)}), saved AS (
      INSERT INTO ${table}
      SELECT ${userId}, ${subjectId} FROM available ON CONFLICT DO NOTHING RETURNING 1
    )
    SELECT version, EXISTS (SELECT 1 FROM saved) AS inserted FROM available`);
  if (!row) throw notFound();
  if (counted !== undefined) {
    const mine = page
      ? Prisma.sql`"artifact_stars" SET "counted_at" = ${counted ? new Date() : null} WHERE "user_id" = ${userId} AND "artifact_id" = ${subjectId}`
      : Prisma.sql`"brick_template_stars" SET "counted_at" = ${counted ? new Date() : null} WHERE "user_id" = ${userId} AND "template_id" = ${subjectId}`;
    // A star that already counts keeps the day it started to
    await prisma.$executeRaw(Prisma.sql`UPDATE ${mine} AND ("counted_at" IS NULL) = ${counted}`);
  }
  const [card] = await withNumbers([{ kind, subjectId }], userId);
  return { starred: true, starCounted: card.starCounted, savedVersion: row.inserted ? row.version : undefined };
}

/** The public number after a change, when there is one to say. */
export async function publicStars({ kind, subjectId }: Target): Promise<number | undefined> {
  const [card] = await withNumbers([{ kind, subjectId }], null);
  return card.stars;
}

export async function discoverStarred(options: Pick<ListOptions, 'limit' | 'after'>, userId: string) {
  const now = new Date();
  const limit = Math.max(1, Math.min(options.limit ?? 24, 100)); // listOnDiscover
  const profile = personFields(Prisma.sql`s."makerId"`, Prisma.sql`s.named`, await hasMakerTables());
  const after = options.after ? Prisma.sql`WHERE (s."listedAt", s.cursor) < (${options.after.listedAt}, ${options.after.listingId})` : Prisma.empty;
  const cards = await prisma.$queryRaw<DiscoverCard[]>(Prisma.sql`
    WITH saves AS (
      ${accessible('artifact', userId, now)}
      UNION ALL
      ${accessible('brick_template', userId, now)}
    )
    SELECT s.kind, s."subjectId", s.version, s."listedAt", s.title, s."artifactKind",
      CASE WHEN s.kind = 'brick_template' THEN s.title ELSE s.brick END AS "brickName",
      ${profile.name} AS "makerName", ${profile.handle} AS "makerHandle",
      COALESCE(listed.id, '') AS "listingId", listed."shelfId", listed."secondShelfId", COALESCE(listed.tags, ARRAY[]::TEXT[]) AS tags, TRUE AS starred
    FROM saves s
    LEFT JOIN LATERAL (
      SELECT l."id", sh."id" AS "shelfId", sh2."id" AS "secondShelfId", ${CHOSEN_TAGS_SQL} AS tags ${discoverListingSql(now)}
        AND l."version_number" = s.version
        AND ((s.kind = 'artifact' AND i."artifact_id" = s."subjectId")
          OR (s.kind = 'brick_template' AND i."brick_template_id" = s."subjectId"))
    ) listed ON TRUE
    ${after}
    ORDER BY s."listedAt" DESC, s.cursor DESC
    LIMIT ${limit + 1}`);
  const items = await withNumbers(cards.slice(0, limit), userId);
  const last = cards[limit - 1];
  return { items, next: cards.length > limit ? { listedAt: last.listedAt, listingId: last.kind + ':' + last.subjectId } : null };
}

import { Prisma } from '@prisma/client';
import { MAX_COPY_DEPTH } from '@/lib/discover';

type Tx = Prisma.TransactionClient;
type Named = { id: string; name: string };
// `teamCopyVersion` is the exact Library revision a team receipt recorded. `pinnedAt` (present, even as null) is the moment of
// publication a pin was made for: the pin is valid only while the artifact still carries that same moment.
type Ref = { artifactId: string; version: number; teamCopyId?: string | null; teamCopyVersion?: number | null; pinnedAt?: Date | null };
// `pinning` also returns when the version was published, for the one caller that stores a pin.
type Scope = { ownerId: string } | { publicOwnerId: string; pinning?: true } | { teamId: string; viewerId: string };

export type Item = {
  artifactId: string;
  version: number;
  title: string;
  kind: string;
  makerName: string;
  teamCopyId?: string;
  canPin?: boolean;
  publishedAt?: Date | null;
};

// Same read boundary as libraryAccess (#1099). Owner or Universe member, never a
// guest or a World visitor. A ban in any World of the Universe also excludes the
// person. Keep permission checks in the query that reads the protected data.
function member(person: Prisma.Sql, team: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM users u JOIN universes t ON t.id = ${team}
    WHERE u.id = ${person} AND NOT u.is_guest
      AND (t.owner_id = u.id OR EXISTS (
        SELECT 1 FROM universe_members m WHERE m.universe_id = t.id AND m.user_id = u.id
      ))
      AND NOT EXISTS (
        SELECT 1 FROM bans b LEFT JOIN worlds w ON w.id = b.world_id
        WHERE b.user_id = u.id AND b.is_active
          AND (b.expires_at IS NULL OR b.expires_at > ${new Date()})
          AND (b.universe_id = t.id OR w.universe_id = t.id OR (b.world_id IS NULL AND b.universe_id IS NULL))
      )
  )`;
}

export async function listTeams(tx: Tx, userId: string): Promise<Named[]> {
  return tx.$queryRaw<Named[]>`
    SELECT team.id, team.name FROM universes team
    WHERE ${member(Prisma.sql`${userId}`, Prisma.sql`team.id`)}
    ORDER BY team.name, team.id`;
}

export async function teamMembers(tx: Tx, viewerId: string, teamId: string): Promise<Named[] | null> {
  const team = Prisma.sql`${teamId}`;
  const members = await tx.$queryRaw<Named[]>`
    SELECT person.id, COALESCE(person.name, '') AS name
    FROM (
      SELECT owner_id AS id FROM universes WHERE id = ${teamId}
      UNION
      SELECT user_id AS id FROM universe_members WHERE universe_id = ${teamId}
    ) roster JOIN users person ON person.id = roster.id
    WHERE ${member(Prisma.sql`${viewerId}`, team)}
      AND ${member(Prisma.sql`person.id`, team)}
    ORDER BY person.name, person.id`;
  return members.some((m) => m.id === viewerId) ? members : null;
}

// The Library owns its copy even if the original is later deleted. Match the
// source version but give the client only the team copy's own id and number.
async function teamItems(tx: Tx, requested: Prisma.Sql, teamId: string, viewerId: string) {
  // Library and the record ship in separate migrations. Never fall back to the
  // personal artifact if the Library schema is not present yet.
  const [schema] = await tx.$queryRaw<{ ready: boolean }[]>`
    SELECT to_regclass('library_items') IS NOT NULL
       AND to_regclass('library_item_versions') IS NOT NULL AS ready`;
  if (!schema?.ready) return [];
  return tx.$queryRaw<Array<Item & { idx: number }>>`
    SELECT DISTINCT ON (r.idx) r.idx, l.id AS "artifactId", l.id AS "teamCopyId",
           v.number AS version, v.title, l.kind, l.maker_name AS "makerName"
    FROM ${requested}
    JOIN library_items l ON l.id = r.copy AND l.source_artifact_id = r.source
    JOIN library_item_versions v ON v.item_id = l.id AND v.source_version = r.version
      AND (r.copy_version IS NULL OR v.number = r.copy_version)
    WHERE l.universe_id = ${teamId} AND l.withdrawn_at IS NULL
      AND ${member(Prisma.sql`${viewerId}`, Prisma.sql`l.universe_id`)}
    ORDER BY r.idx, v.number`;
}

// A pin is explicit, independent of Discover. A link may only show the current
// published version. Suppress moderation holds, including inherited ones from
// copies made before copy_ancestors was populated. Never substitute a draft title.
function pinnable(now: Date): Prisma.Sql {
  return Prisma.sql`(
    a.open_scope IN ('link', 'public') AND a.published_version IS NOT NULL AND a.published_version = v.number
    AND NOT EXISTS (
      SELECT 1 FROM bans b WHERE b.user_id = a.owner_id AND b.is_active
        AND b.world_id IS NULL AND b.universe_id IS NULL AND (b.expires_at IS NULL OR b.expires_at > ${now})
    )
    AND NOT EXISTS (SELECT 1 FROM discover_items d WHERE d.artifact_id = a.id AND d.universe_hold IS NOT NULL)
    AND NOT EXISTS (
      WITH RECURSIVE lineage(id, depth) AS (
        SELECT a.id, 0
        UNION ALL
        SELECT p.copied_from_id, x.depth + 1 FROM lineage x JOIN artifacts p ON p.id = x.id
        WHERE p.copied_from_id IS NOT NULL AND x.depth <= ${MAX_COPY_DEPTH}
      )
      SELECT 1 FROM lineage x LEFT JOIN artifacts p ON p.id = x.id
      WHERE x.depth > ${MAX_COPY_DEPTH} OR x.depth + cardinality(p.copy_ancestors) > ${MAX_COPY_DEPTH}
         OR EXISTS (SELECT 1 FROM discover_holds h WHERE h.kind = 'artifact' AND h.released_at IS NULL
                    AND (h.key = x.id OR h.key = ANY(p.copy_ancestors)))
    )
  )`;
}

export async function visibleItems(tx: Tx, refs: readonly Ref[], scope: Scope): Promise<(Item | null)[]> {
  if (refs.length === 0) return [];
  // Pass only the identifiers in a single parameter. Missing or revoked items
  // leave an empty slot so another day's work cannot shift into their place.
  const keys = refs.map((ref, idx) => ({
    idx, source: ref.artifactId, version: ref.version, copy: ref.teamCopyId, copy_version: ref.teamCopyVersion ?? null,
    pinned: ref.pinnedAt !== undefined, pinned_at: ref.pinnedAt?.toISOString() ?? null,
  }));
  const requested = Prisma.sql`jsonb_to_recordset(${JSON.stringify(keys)}::jsonb)
    AS r(idx int, source text, version int, copy text, copy_version int, pinned boolean, pinned_at timestamp)`;
  const result: (Item | null)[] = refs.map(() => null);
  if ('teamId' in scope) {
    for (const { idx, ...item } of await teamItems(tx, requested, scope.teamId, scope.viewerId)) result[idx] = item;
    return result;
  }

  const now = new Date();
  const viewerIsOwner = 'ownerId' in scope;
  const ownerId = viewerIsOwner ? scope.ownerId : scope.publicOwnerId;
  const rows = await tx.$queryRaw<Array<Item & { idx: number; canPin: boolean }>>`
    SELECT r.idx, a.id AS "artifactId", v.number AS version, a.kind, a.maker_name AS "makerName",
           a.published_at AS "publishedAt",
           COALESCE(CASE WHEN v.number = a.published_version THEN a.published_title END, v.title, '') AS title,
           ${pinnable(now)} AS "canPin"
    FROM ${requested}
    JOIN artifacts a ON a.id = r.source
    JOIN artifact_versions v ON v.artifact_id = a.id AND v.number = r.version
    WHERE a.owner_id = ${ownerId} AND (a.expires_at IS NULL OR a.expires_at > ${now})
      AND (${viewerIsOwner} OR r.copy IS NULL)
      AND (NOT r.pinned OR a.published_at IS NOT DISTINCT FROM r.pinned_at)`;
  const keepPublishedAt = 'pinning' in scope;
  for (const { idx, canPin, publishedAt, ...item } of rows) {
    const shown = keepPublishedAt ? { ...item, publishedAt } : item;
    if (viewerIsOwner) result[idx] = { ...shown, canPin };
    else if (canPin) result[idx] = shown;
  }
  return result;
}

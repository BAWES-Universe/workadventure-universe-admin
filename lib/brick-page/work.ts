import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { libraryAccess } from '@/lib/library-service';
import { MAX_COPY_DEPTH } from '@/lib/discover';
import { requireMayOpen } from '@/lib/artifact-service';
import { artifactFiles } from '@/lib/artifact-storage';
import { pictureKeyFor } from '@/lib/artifact-picture';
import { ArtifactError } from '@/lib/artifacts';
import { PAGE } from './access';

type Published = { id: string; version: number; kind: string; title: string; fileKey: string };

// A link is never a listing. Check both retained ancestry and pre-ancestry copies, even if
// an intermediate copy has gone away. No read of the draft, content, chat, or media.
export function publishedQuery(botId: string, viewer: string, now: Date) {
  return Prisma.sql`
    SELECT a.id, v.number AS version, a.kind, COALESCE(a.published_title, v.title, '') AS title,
           v.file_key AS "fileKey"
    FROM artifacts a JOIN artifact_versions v ON v.artifact_id = a.id AND v.number = a.published_version
    WHERE a.maker_bot_id = ${botId} AND a.owner_id IS NOT NULL
      AND a.open_scope = 'public' AND a.published_at IS NOT NULL AND a.published_version IS NOT NULL
      AND (a.expires_at IS NULL OR a.expires_at > ${now})
      AND NOT EXISTS (SELECT 1 FROM player_blocks b WHERE
        (b.blocker_id = ${viewer} AND b.blocked_id = a.owner_id) OR
        (b.blocker_id = a.owner_id AND b.blocked_id = ${viewer}))
      AND NOT EXISTS (SELECT 1 FROM bans b WHERE b.user_id = a.owner_id AND b.is_active
        AND b.universe_id IS NULL AND b.world_id IS NULL AND (b.expires_at IS NULL OR b.expires_at > ${now}))
      AND NOT EXISTS (
        WITH RECURSIVE chain(id, depth) AS (
          SELECT a.id, 0
          UNION ALL
          SELECT p.copied_from_id, c.depth + 1 FROM chain c JOIN artifacts p ON p.id = c.id
          WHERE p.copied_from_id IS NOT NULL AND c.depth <= ${MAX_COPY_DEPTH}
        )
        SELECT 1 FROM chain c LEFT JOIN artifacts p ON p.id = c.id
        WHERE c.depth > ${MAX_COPY_DEPTH} OR c.depth + cardinality(p.copy_ancestors) > ${MAX_COPY_DEPTH}
          OR EXISTS (SELECT 1 FROM discover_holds h WHERE h.kind = 'artifact' AND h.released_at IS NULL
            AND (h.key = c.id OR h.key = ANY(p.copy_ancestors)))
          OR EXISTS (SELECT 1 FROM discover_items d WHERE d.universe_hold IS NOT NULL
            AND (d.artifact_id = c.id OR d.artifact_id = ANY(p.copy_ancestors)))
      )
    ORDER BY a.published_at DESC, a.id`;
}

function tile(row: Published) {
  const item = { id: row.id, version: row.version, title: row.title, kind: row.kind };
  // Use the existing chat card of precisely this publication. Never render or open
  // a file on a page read. No card (or an absent storage service) means a type tile.
  if (row.kind === 'markdown') return item;
  try {
    return { ...item, picture: artifactFiles.urlFor(pictureKeyFor(row.fileKey)) };
  } catch {
    return item;
  }
}

export async function workFor(botId: string, viewer: string, uuid: string) {
  const newestPage = () => Prisma.sql`${publishedQuery(botId, viewer, new Date())} LIMIT ${PAGE}`;
  const keys = await prisma.$queryRaw<Published[]>(newestPage());
  const allowed = new Map<string, Published>();
  for (const row of keys) {
    try {
      await requireMayOpen(row.id, { person: { signedIn: true, identifier: uuid }, inChat: false });
      allowed.set(row.id, row);
    } catch (error) {
      if (!(error instanceof ArtifactError)) throw error;
    }
  }
  const copies = await prisma.$transaction(async tx => {
    // Resolve the audience before selecting a team's titles, in the same snapshot.
    const teams = await tx.libraryItem.findMany({
      where: { makerBotId: botId, withdrawnAt: null }, select: { universeId: true }, distinct: ['universeId'],
    });
    const ids: string[] = [];
    for (const { universeId } of teams) {
      if (await libraryAccess(universeId, viewer, new Date(), tx)) ids.push(universeId);
    }
    if (!ids.length) return [];
    return tx.$queryRaw<{ id: string; teamId: string; version: number; title: string; kind: string }[]>`
      SELECT i.id, i.universe_id AS "teamId", v.number AS version, v.title, i.kind
      FROM library_items i JOIN library_item_versions v ON v.item_id = i.id AND v.number = i.latest_version
      WHERE i.maker_bot_id = ${botId} AND i.universe_id IN (${Prisma.join(ids)}) AND i.withdrawn_at IS NULL
      ORDER BY v.created_at DESC, i.id LIMIT ${PAGE}`;
  }, { isolationLevel: 'RepeatableRead' });
  // Re-check after asynchronous access calls. Do not mix an earlier title with a new version.
  const final = allowed.size ? await prisma.$queryRaw<Published[]>(newestPage()) : [];
  return [...final.filter(r => allowed.get(r.id)?.version === r.version).map(tile), ...copies].slice(0, PAGE);
}

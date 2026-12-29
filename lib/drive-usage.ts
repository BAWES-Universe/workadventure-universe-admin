import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getServerLimits } from '@/lib/bot-limits';

/**
 * What a person's Drive holds (approved items 28 and 36): the files of their chats with their Bricks, the files a Brick's
 * computer handed them, their Pages, and the files kept from each Brick's computer. Sizes only: nothing is opened.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export interface DriveParts {
  projects: number;
  media: number;
  documents: number;
  other: number;
}

export interface BrickShare {
  /** Null: things whose Brick is gone. */
  botId: string | null;
  bytes: number;
}

export interface DriveUsage {
  used: number;
  parts: DriveParts;
  bricks: BrickShare[];
}

/** The part of the bar a chat file or a result counts in, by its kind and, for a result, its name. */
export function partOfName(name: string): keyof DriveParts {
  const extension = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  if (/^(png|jpe?g|gif|webp|svg|bmp|heic|mp4|mov|webm|mkv|mp3|wav|ogg|m4a|flac)$/.test(extension)) return 'media';
  if (/^(pdf|docx?|xlsx?|pptx?|odt|ods|odp|txt|md|rtf|csv|tsv)$/.test(extension)) return 'documents';
  return 'other';
}

type Row = { bot_id: string | null; part: string; name: string | null; bytes: bigint };

export async function driveUsage(
  userId: string,
  now: Date = new Date(),
  // Inside a transaction: its own connection, and the setting already read (a second connection there can leave the pool with none)
  inside?: { db: Prisma.TransactionClient; findable: number },
): Promise<DriveUsage> {
  const findable = inside ? inside.findable : (await getServerLimits()).files.findable;
  // The same "still findable" rule the Files lists use
  const since = findable > 0 ? new Date(now.getTime() - findable * DAY_MS) : null;
  const rows = await (inside?.db ?? prisma).$queryRaw<Row[]>(Prisma.sql`
    WITH live AS (
      -- One stored file that several rows open is kept once
      SELECT DISTINCT ON (COALESCE(NULLIF(bucket, '') || '/' || NULLIF(file_id, ''), NULLIF(url, ''), id))
             COALESCE(NULLIF(bucket, '') || '/' || NULLIF(file_id, ''), NULLIF(url, ''), id) AS stored, bot_id, kind, size_bytes
      FROM bot_files
      WHERE owner_id = ${userId} AND source IN ('bot', 'person')
        -- Only on their own Bricks: what they sent to someone else's is not in their Drive, and they could not clear it there
        AND bot_id IN (SELECT id FROM bots WHERE owner_id = ${userId} AND room_id IS NULL AND deleted_at IS NULL)
        AND (expires_at IS NULL OR expires_at > ${now})
        AND (${since}::timestamp IS NULL OR created_at >= ${since}::timestamp)
      ORDER BY COALESCE(NULLIF(bucket, '') || '/' || NULLIF(file_id, ''), NULLIF(url, ''), id), created_at
    )
    SELECT bot_id,
           CASE WHEN kind IN ('image', 'audio', 'video') THEN 'media' WHEN kind = 'document' THEN 'documents' ELSE 'other' END AS part,
           NULL::text AS name,
           COALESCE(SUM(GREATEST(size_bytes, 0)), 0)::bigint AS bytes
    FROM live
    GROUP BY 1, 2
    UNION ALL
    SELECT maker_bot_id, 'result', name, size_bytes::bigint FROM owned_results WHERE owner_id = ${userId}
    UNION ALL
    SELECT bot_id, part, NULL, COALESCE(SUM(bytes), 0)::bigint
    FROM (
      SELECT a.maker_bot_id AS bot_id, piece.part, piece.bytes
      FROM artifacts a
      JOIN artifact_versions v ON v.artifact_id = a.id
      CROSS JOIN LATERAL (
        SELECT 'documents' AS part, v.size_bytes::bigint AS bytes
        UNION ALL
        SELECT 'media', CASE WHEN jsonb_typeof(m->'sizeBytes') = 'number' AND m->>'sizeBytes' ~ '^[0-9]+$' THEN (m->>'sizeBytes')::bigint END
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.media) = 'array' THEN v.media ELSE '[]'::jsonb END) m
      ) piece
      WHERE a.owner_id = ${userId} AND (a.expires_at IS NULL OR a.expires_at > ${now})
    ) pages
    GROUP BY 1, 2
    UNION ALL
    SELECT c.bot_id, 'projects', NULL, c.files_bytes
    FROM brick_computers c JOIN bots b ON b.id = c.bot_id
    WHERE b.owner_id = ${userId} AND b.room_id IS NULL AND b.deleted_at IS NULL AND c.files_saved_at IS NOT NULL
    UNION ALL
    -- Deleted files take room until they are cleared or their 30 days pass
    SELECT bot_id, 'other', NULL, COALESCE(SUM(GREATEST(size_bytes, 0)), 0)::bigint
    FROM (
      -- Once per stored file, and not again when a file still here (counted above) opens the same one
      SELECT DISTINCT ON (stored) bot_id, size_bytes
      FROM (
        SELECT COALESCE(NULLIF(bucket, '') || '/' || NULLIF(file_id, ''), NULLIF("row"->>'url', ''), id) AS stored, bot_id, size_bytes, deleted_at
        FROM drive_trash WHERE owner_id = ${userId}
      ) t
      WHERE t.stored NOT IN (SELECT stored FROM live)
      ORDER BY stored, deleted_at
    ) binned
    GROUP BY 1`);
  const parts: DriveParts = { projects: 0, media: 0, documents: 0, other: 0 };
  const byBrick = new Map<string | null, number>();
  for (const row of rows) {
    const bytes = Number(row.bytes);
    const part = row.part === 'result' ? partOfName(row.name ?? '') : (row.part as keyof DriveParts);
    parts[part] += bytes;
    byBrick.set(row.bot_id, (byBrick.get(row.bot_id) ?? 0) + bytes);
  }
  return {
    used: parts.projects + parts.media + parts.documents + parts.other,
    parts,
    bricks: [...byBrick].map(([botId, bytes]) => ({ botId, bytes })),
  };
}

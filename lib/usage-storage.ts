import { getServerLimitsOrThrow } from '@/lib/bot-limits';
import { prisma } from '@/lib/db';

type Brick = { id: string | null; name: string | null };
export type ComputerStorage = Brick & {
  bytes: number;
  payer: 'person' | 'universe' | 'unknown';
  state: 'resting' | 'working' | 'cold' | null;
  machineBytes: number | null;
  copyBytes: number | null;
};
export type FileInventory = Brick & {
  bytes: number;
  chatBytes: number;
  resultBytes: number;
  pageBytes: number;
  unknown: boolean;
};

function size(value: number | bigint): number {
  const bytes = Number(value);
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('invalid_storage_level');
  return bytes;
}

/**
 * Usage counts the newest stored_bytes level per Brick for this person. Take the payer from that same level,
 * never add earlier levels, and never use live machine estimates in the total. The left join deliberately keeps
 * a level whose Brick is gone or can no longer be opened by this person, without returning its id or name.
 */
export async function computerLevels(personId: string): Promise<ComputerStorage[]> {
  const levels = await prisma.$queryRaw<Array<Brick & {
    quantity: bigint; payer: string; machine: string | null; disk: unknown; saved: unknown;
  }>>`
    WITH latest AS (
      SELECT DISTINCT ON (bot_id) bot_id, quantity, payer_kind, detail
      FROM meter_events
      WHERE kind = 'stored_bytes' AND person_key = ${`person:${personId}`} AND bot_id IS NOT NULL
      ORDER BY bot_id, occurred_at DESC, recorded_at DESC
    )
    SELECT b.id, b.name, l.quantity, l.payer_kind AS payer, c.machine,
           l.detail->'machineBytes' AS disk, l.detail->'copyBytes' AS saved
    FROM latest l
    LEFT JOIN bots b ON b.id = l.bot_id AND b.owner_id = ${personId} AND b.room_id IS NULL AND b.deleted_at IS NULL
    LEFT JOIN brick_computers c ON c.bot_id = b.id
    ORDER BY l.quantity DESC, b.id`;
  return levels.map(({ id, name, quantity, payer, machine, disk, saved }) => {
    const bytes = size(quantity);
    const state = machine === 'resting' || machine === 'working' || machine === 'cold' ? machine : null;
    // An old level may have no detail. A newer machine change may also contradict it. In either case only the
    // recorded size is certain. Never claim a disk is gone or that the copy is complete on this evidence.
    const known = typeof disk === 'number' && Number.isSafeInteger(disk) && disk >= 0 &&
      typeof saved === 'number' && Number.isSafeInteger(saved) && saved >= 0 && disk + saved === bytes &&
      (state === null || (state === 'cold' ? disk === 0 : disk > 0));
    return {
      id, name, bytes, payer: payer === 'person' || payer === 'universe' ? payer : 'unknown',
      state: known ? state : null, machineBytes: known ? disk : null, copyBytes: known ? saved : null,
    };
  });
}

/**
 * Separate logical inventory, never an input to a meter or a measure of physical reclamation. Retained results
 * are counted once via owned_results, not also via job cards. Each retained page version has one body plus its
 * own media, even when unpublished. Project only sizes and owner-visible Brick identities, never content or keys.
 */
export async function filesAndPages(personId: string, now: Date): Promise<FileInventory[]> {
  const { files } = await getServerLimitsOrThrow();
  // Same findability, expiry and openable-file rules as liveWhere in brick-files.
  const since = files.findable > 0 ? new Date(now.getTime() - files.findable * 86_400_000) : null;
  const rows = await prisma.$queryRaw<Array<Brick & { chat: bigint; result: bigint; page: bigint; unknown: boolean }>>`
    WITH items AS (
      SELECT bot_id, 'chat' AS kind, size_bytes::bigint AS bytes
      FROM bot_files
      WHERE owner_id = ${personId} AND source IN ('bot', 'person')
        AND (expires_at IS NULL OR expires_at > ${now})
        AND (${since}::timestamp IS NULL OR created_at >= ${since}::timestamp)
        AND (url <> '' OR (bucket <> '' AND file_id <> ''))
      UNION ALL
      SELECT maker_bot_id, 'result', size_bytes::bigint FROM owned_results WHERE owner_id = ${personId}
      UNION ALL
      SELECT a.maker_bot_id, 'page', part.bytes
      FROM artifacts a JOIN artifact_versions v ON v.artifact_id = a.id
      CROSS JOIN LATERAL (
        SELECT v.size_bytes::bigint AS bytes
        UNION ALL
        SELECT CASE WHEN jsonb_typeof(m->'sizeBytes') = 'number' AND m->>'sizeBytes' ~ '^[0-9]+$'
                    THEN (m->>'sizeBytes')::bigint END
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.media) = 'array' THEN v.media ELSE '[null]'::jsonb END) m
      ) part
      WHERE a.owner_id = ${personId} AND (a.expires_at IS NULL OR a.expires_at > ${now})
    )
    SELECT b.id, b.name,
           COALESCE(SUM(i.bytes) FILTER (WHERE kind = 'chat' AND i.bytes >= 0), 0)::bigint AS chat,
           COALESCE(SUM(i.bytes) FILTER (WHERE kind = 'result' AND i.bytes >= 0), 0)::bigint AS result,
           COALESCE(SUM(i.bytes) FILTER (WHERE kind = 'page' AND i.bytes >= 0), 0)::bigint AS page,
           BOOL_OR(i.bytes IS NULL OR i.bytes < 0) AS unknown
    FROM items i
    LEFT JOIN bots b ON b.id = i.bot_id AND b.owner_id = ${personId} AND b.room_id IS NULL AND b.deleted_at IS NULL
    GROUP BY b.id, b.name`;
  return rows.map(({ id, name, chat, result, page, unknown }) => ({
    id, name, bytes: size(chat + result + page), chatBytes: size(chat), resultBytes: size(result), pageBytes: size(page), unknown,
  })).sort((a, b) => b.bytes - a.bytes);
}

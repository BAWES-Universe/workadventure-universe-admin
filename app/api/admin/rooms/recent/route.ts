import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { memberWorldIdsOf } from '@/lib/access-scope';
import { getSessionUser, type SessionUser } from '@/lib/auth-session';
import { canSeeRoom } from '@/lib/room-visibility';
import { roomsOpenByRole } from '@/lib/room-entry';
import { flag } from '@/lib/permissions';
import { andNotSystemOwnedSql, hiddenSystemOwnerId } from '@/lib/system-user';

const ROOM_SELECT = {
  id: true,
  name: true,
  slug: true,
  description: true,
  mapUrl: true,
  isPublic: true,
  enterRoleIds: true,
  world: {
    select: {
      id: true,
      name: true,
      slug: true,
      isPublic: true,
      universe: { select: { id: true, name: true, slug: true, isPublic: true, ownerId: true } },
    },
  },
  _count: { select: { favorites: true } },
} as const;

type RecentRoomRecord = {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  mapUrl: string | null;
  isPublic: boolean;
  enterRoleIds: string[];
  world: {
    id: string;
    name: string;
    slug: string;
    isPublic: boolean;
    universe: { id: string; name: string; slug: string; isPublic: boolean; ownerId: string };
  };
  _count?: { favorites?: number };
};

function isStartRoom(room: RecentRoomRecord): boolean {
  return room.world.universe.slug === 'default' && room.world.slug === 'default' && room.slug === 'default';
}

/**
 * GET /api/admin/rooms/recent - the rooms this person visited most recently, newest first, one entry per room.
 *
 * Personal and access-filtered: only the caller's own visits, and only rooms they may still see. With the admin
 * token (the game, not a person) it is the most recent visits across everyone, as before.
 */
export async function GET(request: NextRequest) {
  try {
    const authHeader = request.headers.get('authorization');
    const isAdminToken =
      authHeader?.startsWith('Bearer ') && authHeader.replace('Bearer ', '').trim() === process.env.ADMIN_API_TOKEN;

    let viewer: SessionUser | null = null;
    if (isAdminToken) {
      requireAuth(request);
    } else {
      viewer = await getSessionUser(request);
      if (!viewer) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const limit = Math.min(20, Math.max(1, parseInt(searchParams.get('limit') || '2', 10) || 2));
    const excludeRoomId = searchParams.get('excludeRoomId');

    const memberWorldIds = viewer ? await memberWorldIdsOf(viewer.id) : new Set<string>();

    const recent: {
      roomId: string;
      roomName: string;
      roomSlug: string;
      roomDescription: string | null;
      roomMapUrl: string | null;
      roomFavorites: number;
      worldId: string;
      worldName: string;
      worldSlug: string;
      universeId: string;
      universeName: string;
      universeSlug: string;
      accessedAt: Date;
    }[] = [];

    // Each room's latest visit, newest first, with everything the list leaves out filtered in the database before
    // the limit applies: the start map, System's rooms once they are hidden, the excluded room and, for a person,
    // rooms they may no longer see (the same rule as canSeeRoom). So the limit always counts rooms that will be
    // shown, however many were hidden before them.
    const hidden = await hiddenSystemOwnerId();
    const whose = viewer
      ? Prisma.sql`AND (ra.user_id = ${viewer.id}${viewer.uuid ? Prisma.sql` OR ra.user_uuid = ${viewer.uuid}` : Prisma.empty})`
      : Prisma.empty;
    // A private room open to chosen roles only asks for one of them (or Admin, or Administrator), as in lib/room-entry.ts.
    // A banned member counts as no member, as in lib/banned.ts
    const notBanned = viewer
      ? Prisma.sql`NOT EXISTS (
          SELECT 1 FROM bans b
          WHERE b.user_id = ${viewer.id} AND b.is_active AND (b.expires_at IS NULL OR b.expires_at > (now() AT TIME ZONE 'utc'))
            AND (b.world_id = w.id OR (b.world_id IS NULL AND (b.universe_id IS NULL OR b.universe_id = u.id)))
        )`
      : Prisma.empty;
    const visible =
      viewer && !viewer.isSuperAdmin
        ? Prisma.sql`AND (
            u.owner_id = ${viewer.id}
            OR CASE WHEN NOT r.is_public AND COALESCE(cardinality(r.enter_role_ids), 0) > 0 THEN
              EXISTS (
                SELECT 1 FROM world_members wm
                LEFT JOIN roles ro ON ro.universe_id = u.id AND ro.key = ANY(wm.tags)
                WHERE wm.world_id = w.id AND wm.user_id = ${viewer.id}
                  AND ('admin' = ANY(wm.tags) OR ro.id = ANY(r.enter_role_ids) OR (ro.permissions & ${flag('ADMINISTRATOR')}::bigint) <> 0)
              )
              AND ${notBanned}
            ELSE
              (r.is_public AND w.is_public AND u.is_public)
              OR (EXISTS (SELECT 1 FROM world_members wm WHERE wm.world_id = w.id AND wm.user_id = ${viewer.id}) AND ${notBanned})
            END
          )`
        : Prisma.empty;
    const latest = await prisma.$queryRaw<Array<{ room_id: string; last_at: Date }>>`
      SELECT ra.room_id, MAX(ra.accessed_at) AS last_at
      FROM room_accesses ra
      JOIN rooms r ON r.id = ra.room_id
      JOIN worlds w ON w.id = r.world_id
      JOIN universes u ON u.id = w.universe_id
      WHERE NOT (u.slug = 'default' AND w.slug = 'default' AND r.slug = 'default')
        ${andNotSystemOwnedSql(hidden)}
        ${excludeRoomId ? Prisma.sql`AND r.id <> ${excludeRoomId}` : Prisma.empty}
        ${whose}
        ${visible}
      GROUP BY ra.room_id
      ORDER BY last_at DESC, ra.room_id
      LIMIT ${limit}`;

    const records = latest.length
      ? await prisma.room.findMany({ where: { id: { in: latest.map((row) => row.room_id) } }, select: ROOM_SELECT })
      : [];
    const byId = new Map(records.map((record) => [record.id, record as RecentRoomRecord]));
    const openByRole = await roomsOpenByRole(viewer?.id, records as RecentRoomRecord[]);

    for (const row of latest) {
      const room = byId.get(row.room_id);
      if (!room) continue;
      // The query applied these already; kept as a guard should the two ever drift apart.
      if (isStartRoom(room) || (hidden && room.world.universe.ownerId === hidden)) continue;
      if (excludeRoomId && room.id === excludeRoomId) continue;
      if (!isAdminToken && !canSeeRoom(room, viewer, memberWorldIds, openByRole)) continue;
      recent.push({
        roomId: room.id,
        roomName: room.name,
        roomSlug: room.slug,
        roomDescription: room.description,
        roomMapUrl: room.mapUrl,
        roomFavorites: room._count?.favorites ?? 0,
        worldId: room.world.id,
        worldName: room.world.name,
        worldSlug: room.world.slug,
        universeId: room.world.universe.id,
        universeName: room.world.universe.name,
        universeSlug: room.world.universe.slug,
        accessedAt: new Date(row.last_at),
      });
    }

    return NextResponse.json({ rooms: recent });
  } catch (error) {
    console.error('Error fetching recent rooms:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

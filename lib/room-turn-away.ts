/**
 * When a change closes a room to somebody who is inside it, they leave at once ("Who can enter", #314). Orbit decides
 * who, by the same rule as the door (canSeeRoom), and words their screen; the game says who is inside and shows it.
 */
import * as Sentry from '@sentry/nextjs';
import type { Prisma } from '@prisma/client';
import { memberWorldIdsOf } from '@/lib/access-scope';
import { prisma } from '@/lib/db';
import { SHARING_KEYS, shareRoomFromRows } from '@/lib/people-settings';
import { roomsOpenByRoleFor } from '@/lib/room-entry';
import { canSeeRoom, isRestricted, type VisibleRoomRecord } from '@/lib/room-visibility';
import { isSuperAdmin } from '@/lib/super-admin';
import { buildPlayUri } from '@/lib/utils';

/** The game takes at most this many people in one request. */
const BATCH = 500;
const TIMEOUT_MS = 5000;

export const CLOSED_ROOM_SELECT = {
  id: true,
  slug: true,
  name: true,
  isPublic: true,
  enterRoleIds: true,
  world: {
    select: {
      id: true,
      name: true,
      slug: true,
      isPublic: true,
      universeId: true,
      universe: { select: { slug: true, isPublic: true, ownerId: true } },
    },
  },
} satisfies Prisma.RoomSelect;

export type ClosedRoom = Prisma.RoomGetPayload<{ select: typeof CLOSED_ROOM_SELECT }>;

/** The screen somebody sees at the door, or (`inside`) when the room closes to them while they are in it. */
export async function closedRoomScreen(
  room: { name: string; enterRoleIds?: string[] | null; isPublic: boolean; world: { name: string; universeId: string } },
  inside: boolean,
): Promise<{ code: 'MEMBERS_ONLY'; title: string; subtitle: string; details: string }> {
  // A role whose badge is off is never named to the people it keeps out
  const roles = isRestricted(room)
    ? await prisma.role.findMany({
        where: { universeId: room.world.universeId, id: { in: room.enterRoleIds ?? [] }, showBadge: true },
        select: { name: true },
        orderBy: { position: 'desc' },
      })
    : [];
  const names = roles.map((role) => role.name);
  const listed = names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}` : names[0];
  const ask = isRestricted(room)
    ? `ask an admin of ${room.world.name} for ${names.length > 1 ? 'one of these roles' : names.length === 1 ? 'this role' : 'a role that opens it'}.`
    : `ask an admin of ${room.world.name} to invite you.`;
  return {
    code: 'MEMBERS_ONLY',
    title: inside ? `You can’t stay in ${room.name}` : `You can’t enter ${room.name}`,
    subtitle: !isRestricted(room)
      ? `It’s open only to members of ${room.world.name}`
      : listed
        ? `It’s open only to ${listed}`
        : 'It’s open only to some roles',
    details: inside ? `To come back, ${ask}` : `${ask[0].toUpperCase()}${ask.slice(1)}`,
  };
}

function gameAddress(): { playUrl: string; token: string } | null {
  const playUrl = process.env.PLAY_URL;
  const token = process.env.ADMIN_API_TOKEN;
  return playUrl && token ? { playUrl, token } : null;
}

function roomUrlOf(playUrl: string, room: ClosedRoom): string {
  return buildPlayUri(playUrl, room.world.universe.slug, room.world.slug, room.slug);
}

/** The ids of the people (not Bricks) in the room right now. Null when the game can't be asked. */
export async function peopleInside(room: ClosedRoom): Promise<string[] | null> {
  const game = gameAddress();
  if (!game) return null;
  try {
    const url = new URL('/room/people', game.playUrl);
    url.searchParams.set('roomUrl', roomUrlOf(game.playUrl, room));
    const response = await fetch(url, { headers: { Authorization: game.token }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return null;
    const body = (await response.json()) as { userUuids?: unknown };
    return Array.isArray(body.userUuids) ? body.userUuids.filter((id): id is string => typeof id === 'string') : null;
  } catch (error) {
    console.error('Could not ask the game who is in a room:', error);
    return null;
  }
}

export interface Leaving {
  userUuid: string;
  /** Null: nobody Orbit knows, so a guest. */
  userId: string | null;
  name: string | null;
}

/**
 * Of the people inside, who may not be there under the room's rule as given (or, with `withoutRoleId`, once that role
 * is taken from them).
 */
export async function whoCannotStay(
  room: ClosedRoom & VisibleRoomRecord,
  userUuids: string[],
  withoutRoleId?: string,
): Promise<Leaving[]> {
  if (userUuids.length === 0) return [];
  // The game knows people by the id it was given at the door: their uuid, or the email they signed in with
  const users = await prisma.user.findMany({
    where: { OR: [{ uuid: { in: userUuids } }, { email: { in: userUuids.filter((id) => id.includes('@')) } }] },
    select: { id: true, uuid: true, email: true, name: true, isGuest: true },
  });
  const byId = new Map(users.flatMap((user) => [[user.uuid, user], ...(user.email ? [[user.email, user] as const] : [])]));
  const signedIn = users.filter((user) => !user.isGuest);
  const openByRole = await roomsOpenByRoleFor(signedIn.map((user) => user.id), [room], withoutRoleId);
  const members = new Map(
    await Promise.all(signedIn.map(async (user) => [user.id, await memberWorldIdsOf(user.id, [room.world.id])] as const)),
  );
  const leaving: Leaving[] = [];
  for (const userUuid of userUuids) {
    const user = byId.get(userUuid);
    const account = user && !user.isGuest ? user : null;
    const stays = canSeeRoom(
      room,
      account ? { id: account.id, isSuperAdmin: isSuperAdmin(account.email) } : null,
      (account && members.get(account.id)) || new Set(),
      (account && openByRole.get(account.id)) || new Set(),
    );
    if (!stays) leaving.push({ userUuid, userId: account?.id ?? null, name: user?.name ?? null });
  }
  return leaving;
}

/**
 * Of these people, those whose room `viewerId` may not be told: they share where they are with no one, or with friends
 * only and the viewer is not one. They leave like anyone else; a screen before the change just does not name them.
 */
export async function hiddenFrom(viewerId: string | null, userIds: string[]): Promise<Set<string>> {
  const others = userIds.filter((id) => id !== viewerId);
  if (others.length === 0) return new Set();
  const [rows, friendships] = await Promise.all([
    prisma.userPreference.findMany({
      where: { userId: { in: others }, key: { in: [...SHARING_KEYS] } },
      select: { userId: true, key: true, value: true },
    }),
    viewerId
      ? prisma.friendship.findMany({
          where: {
            status: 'accepted',
            OR: [
              { user1Id: viewerId, user2Id: { in: others } },
              { user2Id: viewerId, user1Id: { in: others } },
            ],
          },
          select: { user1Id: true, user2Id: true },
        })
      : [],
  ]);
  const friends = new Set(friendships.map((row) => (row.user1Id === viewerId ? row.user2Id : row.user1Id)));
  return new Set(
    others.filter((id) => {
      const share = shareRoomFromRows(rows.filter((row) => row.userId === id));
      return share === 'nobody' || (share === 'friends' && !friends.has(id));
    }),
  );
}

async function turnAwayFrom(room: ClosedRoom): Promise<void> {
  const game = gameAddress();
  const inside = await peopleInside(room);
  if (!game || !inside?.length) return;
  const leaving = await whoCannotStay(room, inside);
  if (leaving.length === 0) return;
  const screen = await closedRoomScreen(room, true);
  for (let from = 0; from < leaving.length; from += BATCH) {
    const response = await fetch(new URL('/room/turn-away', game.playUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: game.token },
      body: JSON.stringify({
        roomUrl: roomUrlOf(game.playUrl, room),
        userUuids: leaving.slice(from, from + BATCH).map((person) => person.userUuid),
        screen,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`The game answered ${response.status} to turning people away`);
  }
}

/**
 * After a change that can close rooms: whoever is inside one and may no longer enter leaves now. Call it once the change
 * is saved. It never fails the change: somebody it could not reach is turned away at the door next time.
 */
export async function turnAwayThoseInside(where: Prisma.RoomWhereInput): Promise<void> {
  if (!gameAddress()) return;
  try {
    const rooms = await prisma.room.findMany({ where: { AND: [where, { isPublic: false }] }, select: CLOSED_ROOM_SELECT });
    const results = await Promise.allSettled(rooms.map(turnAwayFrom));
    for (const result of results) {
      if (result.status === 'rejected') {
        console.error('Could not turn people away from a room:', result.reason);
        Sentry.captureException(result.reason);
      }
    }
  } catch (error) {
    console.error('Could not turn people away after a change:', error);
    Sentry.captureException(error);
  }
}

/** After somebody's roles change: the rooms open to chosen roles only, in this universe (named, or one of its worlds). */
export async function turnAwayAfterRoleChange(place: { universeId: string } | { worldId: string }): Promise<void> {
  const world = 'universeId' in place ? { universeId: place.universeId } : { universe: { worlds: { some: { id: place.worldId } } } };
  await turnAwayThoseInside({ world, enterRoleIds: { isEmpty: false } });
}

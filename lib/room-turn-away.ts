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
import { buildPlayUri, parsePlayUri } from '@/lib/utils';

/** The game takes at most this many people in one request. */
const BATCH = 500;
const TIMEOUT_MS = 5000;
/** How many rooms are asked about at once. */
const ROOMS_AT_ONCE = 10;
/** A second look, for somebody who was let in just before the change and arrived just after the first one. */
export const LOOK_AGAIN_MS = 10_000;
/** Other addresses a room was opened at (before a rename, say) that are still worth asking about. */
const OLD_ADDRESSES = 20;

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

/**
 * The screen somebody sees at the door, or (`inside`) when the room closes to them while they are in it. Roles are
 * named only to the world's members (`nameRoles`): what a world calls its people is not told to a passer-by.
 */
export async function closedRoomScreen(
  room: { name: string; enterRoleIds?: string[] | null; isPublic: boolean; world: { name: string; universeId: string } },
  inside: boolean,
  nameRoles: boolean,
): Promise<{ code: 'MEMBERS_ONLY'; title: string; subtitle: string; details: string }> {
  // A role whose badge is off is never named to the people it keeps out
  const roles = isRestricted(room) && nameRoles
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

/**
 * Every address people in this room may be connected at: today's, and the ones its recent visits came through, so
 * renaming a room, world or universe leaves nobody behind. An address another room has since taken is left alone.
 */
async function addressesOf(playUrl: string, room: ClosedRoom): Promise<string[]> {
  const current = roomUrlOf(playUrl, room);
  const paths = new Set([new URL(current).pathname]);
  const addresses = [current];
  const seen = await prisma.roomAccess.groupBy({
    by: ['playUri'],
    where: { roomId: room.id },
    _max: { accessedAt: true },
    orderBy: { _max: { accessedAt: 'desc' } },
    take: OLD_ADDRESSES,
  });
  for (const { playUri } of seen) {
    let slugs: { universe: string; world: string; room: string };
    let path: string;
    try {
      path = new URL(playUri).pathname;
      slugs = parsePlayUri(playUri);
    } catch {
      continue;
    }
    if (paths.has(path)) continue;
    paths.add(path);
    const now = await prisma.room.findFirst({
      where: { slug: slugs.room, world: { slug: slugs.world, universe: { slug: slugs.universe } } },
      select: { id: true },
    });
    if (!now || now.id === room.id) addresses.push(playUri);
  }
  return addresses;
}

/** The ids of the people the game has at one address. Throws when the game can't tell. */
async function peopleAt(game: { playUrl: string; token: string }, roomUrl: string): Promise<string[]> {
  const url = new URL('/room/people', game.playUrl);
  url.searchParams.set('roomUrl', roomUrl);
  const response = await fetch(url, { headers: { Authorization: game.token }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`The game answered ${response.status} to who is in a room`);
  const body = (await response.json()) as { userUuids?: unknown };
  if (!Array.isArray(body.userUuids)) throw new Error('The game did not say who is in a room');
  return body.userUuids.filter((id): id is string => typeof id === 'string');
}

/**
 * The ids of the people (not Bricks) in the room right now. Empty where there is no game to ask. Null when the game
 * could not be asked, which is not the same as nobody.
 */
export async function peopleInside(room: ClosedRoom): Promise<string[] | null> {
  const game = gameAddress();
  if (!game) return [];
  try {
    const addresses = await addressesOf(game.playUrl, room);
    const inside = await Promise.all(addresses.map((address) => peopleAt(game, address)));
    return [...new Set(inside.flat())];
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
  /** A member of the room's world, who may be told which roles open it. */
  member: boolean;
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
    const member = !!account && !!members.get(account.id)?.has(room.world.id);
    if (!stays) leaving.push({ userUuid, userId: account?.id ?? null, name: user?.name ?? null, member });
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
  if (!game) return;
  for (const roomUrl of await addressesOf(game.playUrl, room)) {
    const inside = await peopleAt(game, roomUrl);
    if (inside.length === 0) continue;
    const leaving = await whoCannotStay(room, inside);
    for (const member of [true, false]) {
      const people = leaving.filter((person) => person.member === member);
      if (people.length === 0) continue;
      const screen = await closedRoomScreen(room, true, member);
      for (let from = 0; from < people.length; from += BATCH) {
        const response = await fetch(new URL('/room/turn-away', game.playUrl), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: game.token },
          body: JSON.stringify({ roomUrl, userUuids: people.slice(from, from + BATCH).map((person) => person.userUuid), screen }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`The game answered ${response.status} to turning people away`);
      }
    }
  }
}

async function onePass(rooms: ClosedRoom[]): Promise<void> {
  for (let from = 0; from < rooms.length; from += ROOMS_AT_ONCE) {
    const results = await Promise.allSettled(rooms.slice(from, from + ROOMS_AT_ONCE).map(turnAwayFrom));
    for (const result of results) {
      if (result.status === 'rejected') {
        console.error('Could not turn people away from a room:', result.reason);
        Sentry.captureException(result.reason);
      }
    }
  }
}

/** Not open to just anyone: the room itself, or its world or universe, is private. */
const CLOSABLE: Prisma.RoomWhereInput = {
  OR: [{ isPublic: false }, { world: { isPublic: false } }, { world: { universe: { isPublic: false } } }],
};

/**
 * After a change that can close rooms: whoever is inside one and may no longer enter leaves now, with a second look
 * shortly after. Call it once the change is saved. It never fails the change: somebody it could not reach is turned
 * away at the door next time.
 */
export async function turnAwayThoseInside(where: Prisma.RoomWhereInput): Promise<void> {
  if (!gameAddress()) return;
  try {
    const find = () => prisma.room.findMany({ where: { AND: [where, CLOSABLE] }, select: CLOSED_ROOM_SELECT });
    const rooms = await find();
    if (rooms.length === 0) return;
    await onePass(rooms);
    // The rules are read again, so a change undone meanwhile turns nobody away
    setTimeout(() => {
      void find().then(onePass).catch((error) => Sentry.captureException(error));
    }, LOOK_AGAIN_MS).unref?.();
  } catch (error) {
    console.error('Could not turn people away after a change:', error);
    Sentry.captureException(error);
  }
}

/** After somebody's roles or membership change, in this universe (named, or through one of its worlds). */
export async function turnAwayAfterRoleChange(place: { universeId: string } | { worldId: string }): Promise<void> {
  const world = 'universeId' in place ? { universeId: place.universeId } : { universe: { worlds: { some: { id: place.worldId } } } };
  await turnAwayThoseInside({ world });
}

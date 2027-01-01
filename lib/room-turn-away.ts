/**
 * When a change closes a room to somebody who is inside it, they leave at once ("Who can enter", #314). Orbit decides
 * who, by the same rule as the door (canSeeRoom), and words their screen; the game says who is inside and shows it.
 */
import * as Sentry from '@sentry/nextjs';
import type { Prisma } from '@prisma/client';
import { memberWorldIdsOf } from '@/lib/access-scope';
import { prisma } from '@/lib/db';
import { SHARING_KEYS, shareRoomFromRows } from '@/lib/people-settings';
import { brickIsHereFor } from '@/lib/brick-visit';
import { roomRuleOf, roomsOpenByRoleFor } from '@/lib/room-entry';
import { canSeeRoom, isRestricted, type VisibleRoomRecord } from '@/lib/room-visibility';
import { isSuperAdmin } from '@/lib/super-admin';
import { buildPlayUri, parsePlayUri } from '@/lib/utils';

/** The game takes at most this many people in one request. */
const BATCH = 500;
const TIMEOUT_MS = 5000;
/** The game is asked about at most this many rooms in one request: it reads no body over 100 KB. */
const ROOMS_PER_ASK = 300;
/** How many rooms people are sent out of at once. */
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

type Game = { playUrl: string; token: string };
type Slugs = { universe: string; world: string; room: string };

/**
 * For each room, every address people in it may be connected at: today's, and the ones its visits came through, so
 * renaming a room, world or universe leaves nobody behind. An address another room has since taken is left alone.
 */
async function addressesOf(playUrl: string, rooms: ClosedRoom[]): Promise<Map<string, string[]>> {
  const addresses = new Map(rooms.map((room) => [room.id, [roomUrlOf(playUrl, room)]]));
  const paths = new Map([...addresses].map(([id, [current]]) => [id, new Set([new URL(current).pathname])]));
  const seen = await prisma.roomAccess.groupBy({
    by: ['roomId', 'playUri'],
    where: { roomId: { in: [...addresses.keys()] } },
    _max: { accessedAt: true },
  });
  const newest = [...seen].sort((a, b) => (b._max.accessedAt?.getTime() ?? 0) - (a._max.accessedAt?.getTime() ?? 0));
  const old: { roomId: string; playUri: string; slugs: Slugs }[] = [];
  for (const { roomId, playUri } of newest) {
    const known = paths.get(roomId);
    if (!known || known.size > OLD_ADDRESSES) continue;
    try {
      const path = new URL(playUri).pathname;
      const slugs = parsePlayUri(playUri);
      if (known.has(path)) continue;
      known.add(path);
      old.push({ roomId, playUri, slugs });
    } catch {
      continue;
    }
  }
  if (old.length === 0) return addresses;
  const holders = await prisma.room.findMany({
    where: { OR: old.map(({ slugs }) => ({ slug: slugs.room, world: { slug: slugs.world, universe: { slug: slugs.universe } } })) },
    select: { id: true, slug: true, world: { select: { slug: true, universe: { select: { slug: true } } } } },
  });
  for (const { roomId, playUri, slugs } of old) {
    const holder = holders.find((room) =>
      room.slug === slugs.room && room.world.slug === slugs.world && room.world.universe.slug === slugs.universe);
    if (!holder || holder.id === roomId) addresses.get(roomId)!.push(playUri);
  }
  return addresses;
}

/**
 * The ids of the people the game has at each of these addresses. Throws when the game can't tell. Those of them in a
 * talk right now are added to `talking`, when one is given.
 */
async function peopleAt(game: Game, roomUrls: string[], talking?: Set<string>): Promise<Map<string, string[]>> {
  const inside = new Map<string, string[]>();
  for (let from = 0; from < roomUrls.length; from += ROOMS_PER_ASK) {
    const asked = roomUrls.slice(from, from + ROOMS_PER_ASK);
    const response = await fetch(new URL('/room/people', game.playUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: game.token },
      body: JSON.stringify({ roomUrls: asked }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`The game answered ${response.status} to who is in a room`);
    const body = (await response.json()) as { people?: Record<string, unknown>; talking?: unknown };
    if (talking && Array.isArray(body.talking)) {
      for (const id of body.talking) if (typeof id === 'string') talking.add(id);
    }
    for (const url of asked) {
      const ids = body.people?.[url];
      if (!Array.isArray(ids)) throw new Error('The game did not say who is in a room');
      inside.set(url, ids.filter((id): id is string => typeof id === 'string'));
    }
  }
  return inside;
}

/**
 * The ids of the people (not Bricks) in each of these rooms right now, asked in one go. Empty where there is no game to
 * ask. Null when the game could not be asked, which is not the same as nobody.
 */
export async function peopleInsideRooms(rooms: ClosedRoom[], talking?: Set<string>): Promise<Map<string, string[]> | null> {
  const game = gameAddress();
  if (!game || rooms.length === 0) return new Map(rooms.map((room) => [room.id, []]));
  try {
    const addresses = await addressesOf(game.playUrl, rooms);
    const inside = await peopleAt(game, [...addresses.values()].flat(), talking);
    return new Map([...addresses].map(([id, urls]) => [id, [...new Set(urls.flatMap((url) => inside.get(url) ?? []))]]));
  } catch (error) {
    console.error('Could not ask the game who is in a room:', error);
    return null;
  }
}

export async function peopleInside(room: ClosedRoom, talking?: Set<string>): Promise<string[] | null> {
  const inside = await peopleInsideRooms([room], talking);
  return inside && (inside.get(room.id) ?? []);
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

/**
 * Asks the game to send these out of the room at this address, with this screen. A batch it fails does not stop the
 * ones after it; the first failure is thrown at the end.
 */
async function sendOut(game: Game, roomUrl: string, userUuids: string[], screen: Awaited<ReturnType<typeof closedRoomScreen>>): Promise<void> {
  const failed: unknown[] = [];
  for (let from = 0; from < userUuids.length; from += BATCH) {
    try {
      const response = await fetch(new URL('/room/turn-away', game.playUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: game.token },
        body: JSON.stringify({ roomUrl, userUuids: userUuids.slice(from, from + BATCH), screen }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`The game answered ${response.status} to turning people away`);
    } catch (error) {
      failed.push(error);
    }
  }
  if (failed.length > 0) throw failed[0];
}

/**
 * The Bricks saved as standing or walking in each of these rooms. The game does not list them among the people, and
 * their person may be elsewhere, so they are read from what is saved.
 */
async function bricksIn(rooms: ClosedRoom[]): Promise<Map<string, string[]>> {
  const where = { roomId: { in: rooms.map((room) => room.id) } };
  const [homes, visits] = await Promise.all([
    prisma.brickHome.findMany({ where, select: { roomId: true, botId: true } }),
    prisma.brickVisit.findMany({ where, select: { roomId: true, botId: true } }),
  ]);
  const placed = new Map<string, string[]>();
  for (const { roomId, botId } of [...homes, ...visits]) {
    if (roomId) placed.set(roomId, [...new Set([...(placed.get(roomId) ?? []), botId])]);
  }
  return placed;
}

/** Tells the game who may now be named the room at this address, so those who stay are shown accordingly. */
async function tellRule(game: Game, room: ClosedRoom, roomUrl: string): Promise<void> {
  const response = await fetch(new URL('/room/rule', game.playUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: game.token },
    body: JSON.stringify({ roomUrl, ...(await roomRuleOf(room)) }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`The game answered ${response.status} to a room's new rule`);
}

/**
 * Sends out of one room, at one address, those of the people there who may no longer be in it, and the Bricks the door
 * would no longer let in.
 */
async function turnAwayFrom(game: Game, room: ClosedRoom, roomUrl: string, inside: string[], bricks: string[]): Promise<void> {
  const leaving = await whoCannotStay(room, inside);
  // The game may fail one of these (a back server it could not reach): the others are still sent, then it is reported
  const failed: unknown[] = [];
  const send = async (userUuids: string[], member: boolean) => {
    try {
      await sendOut(game, roomUrl, userUuids, await closedRoomScreen(room, true, member));
    } catch (error) {
      failed.push(error);
    }
  };
  for (const member of [true, false]) {
    const people = leaving.filter((person) => person.member === member);
    if (people.length > 0) await send(people.map((person) => person.userUuid), member);
  }
  // Asked as the door asks it, by the room's address today, so a Brick that may be here is never sent out
  const address = roomUrlOf(game.playUrl, room);
  const here = await Promise.allSettled(bricks.map((botId) => brickIsHereFor(botId, address)));
  // One that could not be asked about stays, and the others are still dealt with: the second look asks again
  for (const answer of here) if (answer.status === 'rejected') Sentry.captureException(answer.reason);
  const out = bricks
    .filter((_botId, index) => {
      const answer = here[index];
      return answer.status === 'fulfilled' && !answer.value;
    })
    .map((botId) => `bot-${botId}`);
  if (out.length > 0) await send(out, false);
  // Last, so a game that cannot take it still sends people out
  await tellRule(game, room, roomUrl);
  if (failed.length > 0) throw failed[0];
}

/**
 * After a change that opens a room, or the place around a private one: tells the game its rule as it now stands, so
 * those inside are shown accordingly. It never fails the change.
 */
export async function tellGameRoomRule(roomId: string): Promise<void> {
  const game = gameAddress();
  if (!game) return;
  const tell = async () => {
    try {
      const room = await prisma.room.findUnique({ where: { id: roomId }, select: CLOSED_ROOM_SELECT });
      if (!room) return;
      const addresses = (await addressesOf(game.playUrl, [room])).get(room.id) ?? [];
      await Promise.all(addresses.map((url) => tellRule(game, room, url)));
    } catch (error) {
      console.error('Could not tell the game a room is open again:', error);
      Sentry.captureException(error);
    }
  };
  // Told again shortly after, so one call the game missed does not leave people shown as hidden
  setTimeout(() => void tell(), LOOK_AGAIN_MS).unref?.();
  await tell();
}

async function onePass(rooms: ClosedRoom[]): Promise<void> {
  const game = gameAddress();
  if (!game || rooms.length === 0) return;
  const addresses = await addressesOf(game.playUrl, rooms);
  const [inside, placed] = await Promise.all([peopleAt(game, [...addresses.values()].flat()), bricksIn(rooms)]);
  const occupied = rooms.flatMap((room) =>
    (addresses.get(room.id) ?? []).flatMap((url) => {
      const people = inside.get(url) ?? [];
      const bricks = placed.get(room.id) ?? [];
      return people.length > 0 || bricks.length > 0 ? [{ room, url, people, bricks }] : [];
    }));
  for (let from = 0; from < occupied.length; from += ROOMS_AT_ONCE) {
    const results = await Promise.allSettled(
      occupied.slice(from, from + ROOMS_AT_ONCE).map(({ room, url, people, bricks }) => turnAwayFrom(game, room, url, people, bricks)),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        console.error('Could not turn people away from a room:', result.reason);
        Sentry.captureException(result.reason);
      }
    }
  }
}

/**
 * After a world or universe turns public: who may be named the rooms in it has changed, those that stay private now
 * having visitors around them. The game is told about every room there with somebody in it, and again shortly after.
 * It never fails the change.
 */
export async function tellGameRoomsInside(where: Prisma.RoomWhereInput): Promise<void> {
  const game = gameAddress();
  if (!game) return;
  const tell = async () => {
    try {
      const rooms = await prisma.room.findMany({ where, select: CLOSED_ROOM_SELECT });
      if (rooms.length === 0) return;
      const addresses = await addressesOf(game.playUrl, rooms);
      // Where who is inside cannot be read, every room is told: a rule for an empty room does no harm
      const inside = await peopleAt(game, [...addresses.values()].flat()).catch((error: unknown) => {
        console.error('Could not read who is in the rooms of a place turned public:', error);
        Sentry.captureException(error);
        return null;
      });
      const occupied = rooms.flatMap((room) =>
        (addresses.get(room.id) ?? []).filter((url) => !inside || inside.get(url)?.length).map((url) => ({ room, url })));
      for (let from = 0; from < occupied.length; from += ROOMS_AT_ONCE) {
        // One room the game could not take never keeps the others, in this batch or a later one, from being told
        const results = await Promise.allSettled(
          occupied.slice(from, from + ROOMS_AT_ONCE).map(({ room, url }) => tellRule(game, room, url)),
        );
        for (const result of results) {
          if (result.status === 'rejected') {
            console.error('Could not tell the game about a room of a place turned public:', result.reason);
            Sentry.captureException(result.reason);
          }
        }
      }
    } catch (error) {
      console.error('Could not tell the game about the rooms of a place turned public:', error);
      Sentry.captureException(error);
    }
  };
  setTimeout(() => void tell(), LOOK_AGAIN_MS).unref?.();
  await tell();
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
    // The second look reads the rules again, so a change undone meanwhile turns nobody away. It is set first, so a
    // game that fails the first look is still asked again.
    setTimeout(() => {
      void find().then(onePass).catch((error) => Sentry.captureException(error));
    }, LOOK_AGAIN_MS).unref?.();
    await onePass(rooms);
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

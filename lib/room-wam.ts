import * as Sentry from '@sentry/nextjs';
import type { Prisma, PrismaClient, Room } from '@prisma/client';
import {
  builtIn, checkWamExistsDirect, getWamPath, getWamUrl, isBlankWam, listStoredMaps, lockRoomParents, movesSaveFirst,
  moveWam, patchWamMapUrl, readStoredWam, setAsidePath, validWamSegment, wamBelongsTo,
} from './map-storage';
import { ADDRESS_BUILT, type PlaceKind } from './built-address';
import { claimAddress, leaveForwards } from './room-forward';
import {
  finishRoomFileMoves, hasUnfinishedMove, moveSavedFolders, noteValueMoves, renamedFolders, retargetMapUrls,
  sendValueMoves, type Folder,
} from './room-move';
import { staleMessage } from './stale-save';

// A switch or another discovery may have selected a different file while this read was in flight.
type RoomBinding = Pick<Room, 'id' | 'worldId' | 'slug' | 'wamUrl' | 'mapUrl'>;

export function roomBinding(room: RoomBinding) {
  const { id, worldId, slug, wamUrl, mapUrl } = room;
  return { id, worldId, slug, wamUrl, mapUrl };
}

// Concurrent visits may discover the same file. Only discovery can accept that exact
// result in addition to the original link. A switch repair still needs the original binding.
// A fallback address is recorded only if the room has not been saved since it was read:
// two switches can return the selection to its old value while this read was in flight.
export function discoveryBinding(
  room: RoomBinding & Partial<Pick<Room, 'updatedAt'>>, target: string, universe: string, world: string, fallback = false
) {
  const { wamUrl, ...selection } = roomBinding(room);
  return {
    ...selection,
    world: { slug: world, universe: { slug: universe } },
    OR: [{ wamUrl, ...(fallback && { updatedAt: room.updatedAt }) }, { wamUrl: target }],
  };
}

// Preserve the old file key, never its origin. Only take the stored host segment when
// the rest of the path belongs to this room. A visitor's choice of link cannot change it.
export function roomWamAddresses(
  storage: string, primary: string, universe: string, world: string, room: string, stored?: string | null
) {
  const domains = new Set<string>();
  if (stored) {
    try {
      const [domain, u, w, r, file] = new URL(stored).pathname.split('/').slice(-5).map(decodeURIComponent);
      if (domain && validWamSegment(domain) && u === universe && w === world && r === room && file === 'map.wam') {
        domains.add(domain);
      }
    } catch {
      // Legacy rows can contain a relative or otherwise obsolete link.
    }
  }
  domains.add(primary);
  if (process.env.DEFAULT_DOMAIN) domains.add(process.env.DEFAULT_DOMAIN);
  return [...domains].map(domain => ({
    path: getWamPath(domain, universe, world, room),
    url: getWamUrl(domain, universe, world, room, storage),
  }));
}

type RoomWamAddress = ReturnType<typeof roomWamAddresses>[number];

// Visits are frequent and these conditions persist: say each once per process.
const reported = new Set<string>();
export function reportRoomStorage(message: string, address: string, extra: Record<string, unknown> = {}) {
  const key = `${message} ${address}`;
  if (reported.has(key)) return;
  reported.add(key);
  console.error(key, extra);
  Sentry.captureMessage(message, { level: 'error', extra: { address, ...extra } });
}

// A bare host name must not make every room address fail. Use it as https and say so.
export function configuredPlayUrl() {
  const play = process.env.PLAY_URL;
  if (!play || /^https?:\/\//i.test(play)) return play;
  reportRoomStorage('PLAY_URL has no http or https scheme, so https is assumed. Set it to the full play address.', play);
  return `https://${play}`;
}

// PLAY_URL or DEFAULT_DOMAIN may have changed since the file was written. It is not adopted by itself:
// a new room must not take a file left behind under another host name. Say where it is.
function reportOtherHostCopy(maps: Record<string, unknown>, addresses: RoomWamAddress[]) {
  const suffix = addresses[0].path.slice(addresses[0].path.indexOf('/'));
  for (const path of Object.keys(maps)) {
    if (path.endsWith(suffix) && !addresses.some(address => address.path === path)) {
      reportRoomStorage(
        'A map for this room is stored under another host name. Set DEFAULT_DOMAIN to that host to bring it back.', path
      );
    }
  }
}

// Several host names can each hold a file for this room. A blank copy must not hide one with areas or objects.
async function furnishedCopy(
  storage: string, token: string, first: RoomWamAddress, rest: RoomWamAddress[], deadline?: number
) {
  const copies: RoomWamAddress[] = [];
  for (const address of rest) {
    if (await checkWamExistsDirect(storage, address.path, token, deadline)) copies.push(address);
  }
  if (!copies.length) return first;
  reportRoomStorage(
    'This room has a map file under more than one host name. Check PLAY_URL and DEFAULT_DOMAIN.',
    first.path, { copies: copies.map(copy => copy.path) }
  );
  if (!isBlankWam(await readStoredWam(first.url, token, deadline))) return first;
  for (const copy of copies) {
    if (!isBlankWam(await readStoredWam(copy.url, token, deadline))) return copy;
  }
  return first;
}

// A visit still opens the first copy when the others cannot be compared.
async function preferFurnished(storage: string, token: string, first: RoomWamAddress, rest: RoomWamAddress[]) {
  try {
    return await furnishedCopy(storage, token, first, rest);
  } catch (error) {
    console.warn('Could not compare the copies of this room map:', error);
  }
  return first;
}

// A map switch must change the file a visit opens, so it fails when the copies cannot be compared.
export async function findSwitchTarget(
  storage: string, token: string, addresses: RoomWamAddress[], deadline: number
) {
  // The patch itself checks that a single address has a file.
  if (addresses.length === 1) return addresses[0];
  for (const [index, address] of addresses.entries()) {
    if (await checkWamExistsDirect(storage, address.path, token, deadline)) {
      return furnishedCopy(storage, token, address, addresses.slice(index + 1), deadline);
    }
  }
}

export async function findRoomWam(storage: string, token: string, addresses: RoomWamAddress[]) {
  if (addresses.length === 1) {
    // The list can be stale after a restart. A hit avoids a second request, a miss must be verified.
    const maps = await listStoredMaps(storage, token);
    const [only] = addresses;
    if (maps[only.path] !== undefined || await checkWamExistsDirect(storage, only.path, token)) return only;
    reportOtherHostCopy(maps, addresses);
    return;
  }
  // A stale list entry must not select a different host from the role inventory's direct reads.
  for (const [index, address] of addresses.entries()) {
    // An alternate is considered only after the preceding address returned a direct 404.
    if (await checkWamExistsDirect(storage, address.path, token)) {
      return preferFurnished(storage, token, address, addresses.slice(index + 1));
    }
  }
  await listStoredMaps(storage, token).then(maps => reportOtherHostCopy(maps, addresses)).catch(() => undefined);
}

// Said when waiting will not help, so it does not ask the person to try again.
const cannotChangeAddress = () => new RoomAddressError(503,
  'This address can\u2019t be changed right now. Nothing was changed. You can still change the name.', ADDRESS_BUILT);

type AddressedRoom = { id: string; universe: string; world: string; slug: string; wamUrl?: string | null };

type RenamedPlace = {
  kind: PlaceKind; id: string; slug: string; next: string; universe?: { id: string; slug: string };
};

const uncheckedAddress = () => new RoomAddressError(503, 'Could not check this room address. Please try again.');

const takenAddress = () =>
  new RoomAddressError(409, 'This address already has a saved map. Choose another address.', ADDRESS_BUILT);

/** The folders a rename has to move, if map storage holds any. Refuses the save when they could not be moved. */
async function foldersToMove(place: RenamedPlace, rooms: AddressedRoom[]) {
  const { PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: token } = process.env;
  const play = configuredPlayUrl();
  if (!storage || !token || !play) {
    // With no map storage at all there are no files. Half of it set up, or a room that had one, cannot be told.
    if (!storage && !token && !rooms.some(room => room.wamUrl)) return;
    console.warn('Could not move room maps: map storage is not fully configured.');
    throw uncheckedAddress();
  }
  const address = place.kind === 'universe' ? [place.slug]
    : place.kind === 'world' ? [place.universe!.slug, place.slug]
      : [rooms[0].universe, rooms[0].world, place.slug];
  const holds = (room: AddressedRoom) => [room.universe, room.world, room.slug].every(validWamSegment);
  // A stored map under an address that cannot be worked out would be left behind.
  if (![...address, place.next].every(validWamSegment) || rooms.some(room => room.wamUrl && !holds(room))) {
    if (!rooms.some(room => room.wamUrl)) return;
    reportRoomStorage(
      'A room has a map under an address map storage cannot hold, so its address cannot change.', address.join('/'));
    throw cannotChangeAddress();
  }
  let savesFirst: boolean;
  try {
    savesFirst = await movesSaveFirst(storage, token);
  } catch (error) {
    console.warn('Could not reach map storage to move room maps:', error);
    throw uncheckedAddress();
  }
  if (!savesFirst) {
    console.warn('Not moving room maps: map-storage does not save waiting edits before a move. Update it with the game.');
    // This lasts until map-storage is updated, so it does not ask the person to try again.
    throw cannotChangeAddress();
  }
  const host = new URL(play).hostname;
  // A room's map may still be filed under an earlier host name, which its stored link names.
  const domains = rooms
    .filter(holds)
    .flatMap(room => roomWamAddresses(storage, host, room.universe, room.world, room.slug, room.wamUrl))
    .map(({ path }) => path.split('/')[0]);
  const folders = renamedFolders(address, place.next,
    [host, ...(process.env.DEFAULT_DOMAIN ? [process.env.DEFAULT_DOMAIN] : []), ...domains]);
  return { storage, token, folders };
}

// A room going back to an address it left finds its own map there. The blank one made since makes way for it.
async function setBlankAside(storage: string, token: string, folders: Folder[], roomId: string) {
  for (const { from, to } of folders) {
    const map = `${from}/map.wam`;
    if (!await checkWamExistsDirect(storage, `${to}/map.wam`, token)) continue;
    if (!await checkWamExistsDirect(storage, map, token)) continue;
    const wam = await readStoredWam(`${storage.replace(/\/$/, '')}/${map}`, token);
    if (isBlankWam(wam) && !builtIn(wam)) {
      await moveWam(storage, map, `${setAsidePath(map, roomId)}.${crypto.randomUUID()}`, token);
    }
  }
}

/**
 * Brings what is saved under an address to its new one, and leaves the old links leading there. Run it in the
 * transaction that writes the new address: it first locks what is being renamed, which a first visit waits for before
 * it creates a file, and it refuses a page whose old address (or, for a world, universe address) was renamed
 * meanwhile. It returns what must still run after the new address is written, when nobody else can take it: a world
 * or universe is refused if a room would find a saved map there, and the files move.
 */
export async function keepBuiltAddress(
  db: PrismaClient,
  tx: Prisma.TransactionClient,
  place: RenamedPlace,
  rooms: () => Promise<AddressedRoom[]>
): Promise<() => Promise<void>> {
  // Rooms first, then their parents, as a first visit takes them. The other way round, each can wait for the other.
  await lockRoomsUnder(tx, place);
  // A world's files are filed under its universe's address, which must be the one they are looked up by.
  if (!await lockAt(tx, place) || (place.universe && !await holdUniverse(tx, place.universe))) {
    throw new RoomAddressError(409, staleMessage(place.kind, true));
  }
  const addressed = await rooms();
  const saved = await foldersToMove(place, addressed);
  // Undone with the rest if anything below refuses the save.
  const part = place.kind === 'room' ? 'slug' : place.kind;
  const renamed = <T>(room: T) => ({ ...room, [part]: place.next });
  await leaveForwards(tx, addressed, renamed);
  // With no game address there is nobody to tell.
  if (configuredPlayUrl()) await noteValueMoves(tx, addressed, renamed);
  return async () => {
    // A room's new address is checked where it is reserved.
    if (place.kind !== 'room') {
      await refuseSavedMaps(addressed.map(room => ({ ...room, [place.kind]: place.next })));
    }
    if (!saved) return;
    const { storage, token, folders } = saved;
    try {
      if (place.kind === 'room') await setBlankAside(storage, token, folders, place.id);
      if (await moveSavedFolders(db, storage, token, place.kind, place.id, folders)) throw takenAddress();
    } catch (error) {
      if (error instanceof RoomAddressError) throw error;
      console.warn('Could not move the room maps to the new address:', error);
      throw uncheckedAddress();
    }
    // A stored link to a file that moved would be handed to whatever reads it before the next visit.
    await tx.room.updateMany({ where: { id: { in: addressed.map(room => room.id) } }, data: { wamUrl: null } });
    await retargetMapUrls(tx, storage, folders);
  };
}

/** Around a change of address: an earlier move is finished first, and this one is finished or undone after. */
export async function changingAddress<T>(db: PrismaClient, universe: string, change: () => Promise<T>): Promise<T> {
  await finishRoomFileMoves(db);
  if (await hasUnfinishedMove(db, universe)) throw uncheckedAddress();
  try {
    return await change();
  } finally {
    await finishRoomFileMoves(db);
    await sendValueMoves(db, configuredPlayUrl());
  }
}

/**
 * A deleted world leaves its map files, and a visit opens whatever map is at a room's address. So a room is never
 * renamed onto one: it would serve what someone else built.
 */
async function refuseSavedMaps(rooms: AddressedRoom[]) {
  const { PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: token } = process.env;
  const play = configuredPlayUrl();
  if (!storage || !token || !play) return;
  const host = new URL(play).hostname;
  // An old row whose address map storage cannot hold has no file to find, here as in the survey.
  const addresses = rooms
    .filter(room => [room.universe, room.world, room.slug].every(validWamSegment))
    .flatMap(room => roomWamAddresses(storage, host, room.universe, room.world, room.slug, room.wamUrl));
  const end = Date.now() + 30_000;
  let saved: boolean[] = [];
  try {
    for (let from = 0; from < addresses.length && !saved.includes(true); from += 8) {
      if (Date.now() >= end) throw new DOMException('Checking the new address took too long', 'TimeoutError');
      saved = await Promise.all(addresses.slice(from, from + 8)
        .map(({ path }) => checkWamExistsDirect(storage, path, token, end)));
    }
  } catch (error) {
    console.warn('Could not check the new address for saved maps:', error);
    throw new RoomAddressError(503, 'Could not check this room address. Please try again.');
  }
  if (saved.includes(true)) {
    throw takenAddress();
  }
}

async function lockRoomsUnder(tx: Prisma.TransactionClient, { kind, id }: { kind: PlaceKind; id: string }) {
  if (kind === 'world') {
    await tx.$queryRaw`SELECT id FROM rooms WHERE world_id = ${id} ORDER BY id FOR NO KEY UPDATE`;
  } else if (kind === 'universe') {
    await tx.$queryRaw`SELECT r.id FROM rooms r JOIN worlds w ON w.id = r.world_id
      WHERE w.universe_id = ${id} ORDER BY r.id FOR NO KEY UPDATE OF r`;
  }
}

async function holdUniverse(tx: Prisma.TransactionClient, { id, slug }: { id: string; slug: string }) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM universes WHERE id = ${id} AND slug = ${slug} FOR SHARE`;
  return rows.length > 0;
}

async function lockAt(tx: Prisma.TransactionClient, { kind, id, slug }: { kind: PlaceKind; id: string; slug: string }) {
  const rows = await (kind === 'room'
    ? tx.$queryRaw<{ id: string }[]>`SELECT id FROM rooms WHERE id = ${id} AND slug = ${slug} FOR UPDATE`
    : kind === 'world'
      ? tx.$queryRaw<{ id: string }[]>`SELECT id FROM worlds WHERE id = ${id} AND slug = ${slug} FOR UPDATE`
      : tx.$queryRaw<{ id: string }[]>`SELECT id FROM universes WHERE id = ${id} AND slug = ${slug} FOR UPDATE`);
  return rows.length > 0;
}

/** A deleted room's address can be used again: its file is renamed aside, never removed. */
export async function retireRoomWams(
  db: PrismaClient, universe: string, world: string, room: Pick<Room, 'id' | 'slug' | 'wamUrl'>
) {
  const { PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: token } = process.env;
  const play = configuredPlayUrl();
  if (!storage || !token || !play) return;
  try {
    const host = new URL(play).hostname;
    await db.$transaction(async tx => {
      // A new room waits here before it checks this address, so its file cannot appear while we move.
      await lockRoomAddress(tx, universe, world, room.slug);
      // One that got here first found no file of ours: anything at this address now is its own.
      const replaced = await tx.room.count({
        where: { slug: room.slug, world: { slug: world, universe: { slug: universe } } },
      });
      if (replaced) return;
      for (const { path } of roomWamAddresses(storage, host, universe, world, room.slug, room.wamUrl)) {
        if (await checkWamExistsDirect(storage, path, token)) {
          await moveWam(storage, path, `${path}.deleted-${room.id}`, token);
        }
      }
    }, { timeout: 60_000 });
  } catch (error) {
    reportRoomStorage(
      'A deleted room\'s map file could not be moved aside, so its address stays reserved.',
      `${universe}/${world}/${room.slug}`, { error: String(error) }
    );
  }
}

// Held until the transaction ends: reserving an address and moving a deleted room's file off it take turns.
function lockRoomAddress(tx: Prisma.TransactionClient, universe: string, world: string, room: string) {
  return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`room-address:${universe}/${world}/${room}`}, 0))`;
}

export class RoomAddressError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

// Hold the unique address while checking storage. Another room cannot claim and vacate
// this address between the check and commit. A conflict rolls back the uncommitted row.
// `moving` is the room being renamed. It may return to an address it left, and to no other occupied one.
export async function reserveRoomAddress<T extends { worldId: string; mapUrl?: string | null }>(
  db: PrismaClient, universe: string, world: string, room: string,
  save: (tx: Prisma.TransactionClient) => Promise<T>,
  moving?: Pick<Room, 'id' | 'slug' | 'wamUrl'>,
  // Runs after every check on the new address has passed, just before the commit.
  leave?: () => Promise<void>
): Promise<T> {
  if (![universe, world, room].every(validWamSegment)) throw new RoomAddressError(400, 'Invalid room address.');
  const { PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: token } = process.env;
  const play = configuredPlayUrl();
  if (!storage || !token || !play) {
    const saved = await save(db);
    await claimAddress(db, universe, world, room);
    return saved;
  }
  try {
    return await db.$transaction(async tx => {
      const saved = await save(tx);
      // Saving a rename first checks the address being left, which has its own limit.
      const deadline = Date.now() + 11_000;
      if (!await lockRoomParents(tx, saved.worldId, universe, world)) throw new RoomAddressError(409, 'The world address changed. Reload before saving.');
      await lockRoomAddress(tx, universe, world, room);
      const host = new URL(play).hostname;
      const owner = moving && { roomId: moving.id, worldId: saved.worldId };
      const returningTo: string[] = [];
      for (const { path, url } of roomWamAddresses(storage, host, universe, world, room)) {
        if (!await checkWamExistsDirect(storage, path, token, deadline)) continue;
        if (!owner || !await wamBelongsTo(url, owner, token, deadline)) {
          throw new RoomAddressError(409, 'This address already has a saved map. Choose another room address.', ADDRESS_BUILT);
        }
        returningTo.push(path);
      }
      // The map may have been switched since the room was last at this address.
      if (saved.mapUrl) {
        for (const path of returningTo) await patchWamMapUrl(storage, path, saved.mapUrl, token, deadline);
      }
      await leave?.();
      await claimAddress(tx, universe, world, room);
      return saved;
    }, { timeout: moving ? 90_000 : 12_000 });
  } catch (error) {
    if (error instanceof RoomAddressError) throw error;
    if (error instanceof Error && 'code' in error) {
      if (error.code === 'P2025') throw error;
      if (error.code === 'P2002') throw new RoomAddressError(409, 'Room address already in use.');
    }
    console.warn('Could not reserve the new room address:', error);
    throw new RoomAddressError(503, 'Could not check this room address. Please try again.');
  }
}

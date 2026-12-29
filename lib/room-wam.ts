import * as Sentry from '@sentry/nextjs';
import type { Prisma, PrismaClient, Room } from '@prisma/client';
import {
  builtIn, checkWamExistsDirect, getWamPath, getWamUrl, isBlankWam, listStoredMaps, lockRoomParents, movesSaveFirst,
  moveWam, patchWamMapUrl, readLiveWam, readSetAside, readStoredWam, setAsidePath, validWamSegment, wamBelongsTo,
} from './map-storage';
import { ADDRESS_BUILT, addressBuiltMessage, type Built, type PlaceKind } from './built-address';
import { claimAddress, leaveForwards } from './room-forward';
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

type LeftAddress = RoomWamAddress & { roomId: string };

// The stored file and the editor's copy: a change made seconds ago is only in the second one.
async function builtAt(
  storage: string, token: string, { path, url, roomId }: LeftAddress, deadline: number
): Promise<Built | 'empty' | undefined> {
  const [left, there] = await Promise.all([
    readSetAside(storage, path, roomId, token, deadline),
    checkWamExistsDirect(storage, path, token, deadline),
  ]);
  // An interrupted move left something built aside. It goes back before anything else is decided.
  if (left?.built) {
    if (there) {
      reportRoomStorage('A room has a map set aside and another at its address.', setAsidePath(path, roomId));
      return left.built;
    }
    await moveWam(storage, setAsidePath(path, roomId), path, token);
  } else if (!there) return;
  const stored = builtIn(await readStoredWam(url, token, deadline));
  if (stored === 'content') return stored;
  const live = builtIn(await readLiveWam(url, token, deadline));
  return (live === 'content' ? live : stored ?? live) ?? 'empty';
}

/**
 * What one of these rooms has saved at its current address, which a new address would leave behind, and the empty map
 * files found there. Refuses the save (503), naming the room, when that cannot be told.
 */
async function surveyRooms(rooms: AddressedRoom[]): Promise<{ built?: Built; empty: LeftAddress[] }> {
  const empty: LeftAddress[] = [];
  if (!rooms.length) return { empty };
  const { PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: token } = process.env;
  const play = configuredPlayUrl();
  if (!storage || !token || !play) {
    // With no map storage at all there are no files. Half of it set up, or a room that had one, cannot be told.
    if (!storage && !token && !rooms.some(room => room.wamUrl)) return { empty };
    console.warn('Could not check for room maps: map storage is not fully configured.');
    throw new RoomAddressError(503, 'Could not check this room address. Please try again.');
  }
  let unread: string | undefined;
  // The save must not still be checking after the person has been told it failed, so the whole check ends here.
  const end = Date.now() + 45_000;
  try {
    const host = new URL(play).hostname;
    const addresses = rooms.flatMap(room => {
      const name = `${room.universe}/${room.world}/${room.slug}`;
      if (![room.universe, room.world, room.slug].every(validWamSegment)) {
        // Only a legacy room without a stored map can safely be left out of the survey.
        if (!room.wamUrl) return [];
        reportRoomStorage('A room has a saved map at an address that cannot be checked, so the address stays.', name);
        throw cannotChangeAddress();
      }
      return roomWamAddresses(storage, host, room.universe, room.world, room.slug, room.wamUrl)
        .map(address => ({ ...address, roomId: room.id, room: name }));
    });
    let found: Built | undefined;
    for (let from = 0; from < addresses.length; from += 8) {
      // Each batch has its own time limit too, so one slow batch does not use up the whole time.
      if (Date.now() >= end) throw new DOMException('Checking the rooms took too long', 'TimeoutError');
      const deadline = Math.min(Date.now() + 10_000, end);
      const built = await Promise.all(addresses.slice(from, from + 8).map(address =>
        builtAt(storage, token, address, deadline).catch(error => {
          unread ??= address.room;
          throw error;
        })));
      if (built.includes('content')) return { built: 'content', empty };
      if (built.includes('settings')) found = 'settings';
      empty.push(...addresses.slice(from, from + 8).filter((_address, index) => built[index] === 'empty'));
    }
    return { built: found, empty };
  } catch (error) {
    if (error instanceof RoomAddressError) throw error;
    console.warn('Could not check what is built under this address:', unread, error);
    // Out of time, the room being read is not the one at fault.
    throw new RoomAddressError(503, unread && Date.now() < end
      ? `Could not check the room at ${unread}. Please try again.`
      : 'Could not check this room address. Please try again.');
  }
}

/**
 * Moves the empty map files off an address being left. Someone inside can still be saving: map-storage puts what is
 * waiting into the file before it moves it, and takes nothing for it afterwards. So each moved file is read again, and
 * if something was built meanwhile all of them go back and the address stays.
 */
async function setAside(files: LeftAddress[], kind: PlaceKind) {
  if (!files.length) return;
  const { PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: token } = process.env;
  const moved: { path: string; aside: string }[] = [];
  const end = Date.now() + 30_000;
  try {
    if (!await movesSaveFirst(storage!, token!)) {
      console.warn('Not moving room maps: map-storage does not save waiting edits before a move. Update it with the game.');
      // This lasts until map-storage is updated.
      throw cannotChangeAddress();
    }
    for (const { path, url, roomId } of files) {
      if (Date.now() >= end) throw new DOMException('Leaving the address took too long', 'TimeoutError');
      const aside = setAsidePath(path, roomId);
      // An empty one left there by an earlier move makes way.
      if (await checkWamExistsDirect(storage!, aside, token!, end)) {
        await moveWam(storage!, aside, `${aside}.${crypto.randomUUID()}`, token!);
      }
      // Noted before the call: a move can happen although its reply is lost.
      moved.push({ path, aside });
      await moveWam(storage!, path, aside, token!);
      const built = builtIn(await readStoredWam(setAsidePath(url, roomId), token!, end));
      if (built) throw new RoomAddressError(409, addressBuiltMessage(kind, built), ADDRESS_BUILT);
    }
  } catch (error) {
    for (const { path, aside } of moved) {
      await moveWam(storage!, aside, path, token!).catch(failure =>
        // The next visit or rename finds it under this name and puts it back.
        reportRoomStorage('A room map was moved aside and could not be put back.', aside, { error: String(failure) }));
    }
    if (error instanceof RoomAddressError) throw error;
    console.warn('Could not move the empty room maps off the old address:', error);
    throw new RoomAddressError(503, 'Could not check this room address. Please try again.');
  }
}

/**
 * Keeps a new address from leaving anything built behind. Run it in the transaction that writes the new address: it
 * first locks what is being renamed, which a first visit waits for before it creates a file, and it refuses a page
 * whose old address (or, for a world, universe address) was renamed meanwhile. It throws 409 while something is
 * built, and returns what must still run after the new address is written, when nobody else can take it: a world or
 * universe is refused if a room would find a saved map there, and the empty files leave the old address.
 */
export async function keepBuiltAddress(
  tx: Prisma.TransactionClient,
  place: { kind: PlaceKind; id: string; slug: string; next: string; universe?: { id: string; slug: string } },
  rooms: () => Promise<AddressedRoom[]>
): Promise<() => Promise<void>> {
  // Rooms first, then their parents, as a first visit takes them. The other way round, each can wait for the other.
  await lockRoomsUnder(tx, place);
  // A world's files are filed under its universe's address, which must be the one they are looked up by.
  if (!await lockAt(tx, place) || (place.universe && !await holdUniverse(tx, place.universe))) {
    throw new RoomAddressError(409, staleMessage(place.kind, true));
  }
  const addressed = await rooms();
  const { built, empty } = await surveyRooms(addressed);
  if (built) throw new RoomAddressError(409, addressBuiltMessage(place.kind, built), ADDRESS_BUILT);
  // Undone with the rest if anything below refuses the save.
  const part = place.kind === 'room' ? 'slug' : place.kind;
  await leaveForwards(tx, addressed, room => ({ ...room, [part]: place.next }));
  return async () => {
    // A room's new address is checked where it is reserved.
    if (place.kind !== 'room') {
      await refuseSavedMaps(addressed.map(room => ({ ...room, [place.kind]: place.next })));
    }
    if (!empty.length) return;
    await setAside(empty, place.kind);
    // A stored link to a file that is no longer there would be handed to whatever reads it before the next visit.
    await tx.room.updateMany({ where: { wamUrl: { in: empty.map(file => file.url) } }, data: { wamUrl: null } });
  };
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
    throw new RoomAddressError(409, 'This address already has a saved map. Choose another address.', ADDRESS_BUILT);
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

/**
 * "One old map under four names" (Khalid's yes, 25 Dec 2026): the rooms made from the four old entries open a map on
 * somebody else's page. This moves them to our own copy of it, which is the same map with one difference (the music is
 * named by its full address on the old page, so it sounds the same). Runs by itself when Orbit starts, until it has
 * moved every one of them; there is a way back, which also stops it moving them again.
 *
 * Nothing moves before the copy is published and checked: the map file is the very one that was reviewed, and every
 * picture it draws is there and, while the old page still answers, the same bytes as the old one. Nothing moves either
 * before map storage keeps unsaved edits through a map switch (Orbit is released before the game, so at first it does
 * not). Each room is then moved like a map switch in the room's settings, and its file is read before and after: only
 * the map link may differ.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Prisma } from '@prisma/client';
import * as Sentry from '@sentry/nextjs';
import { prisma } from './db';
import { checkWamExistsDirect, lockRoomParents, patchWamMapUrl, readStoredWam, storageKeepsEdits } from './map-storage';
import { OLD_MAP, OWN_MAP } from './old-map';
import { configuredPlayUrl, findSwitchTarget, roomWamAddresses } from './room-wam';

export { OLD_MAP, OWN_MAP };
/** The reviewed copy (universe-maps #30). Another file at that address is not the copy, and nothing moves onto it. */
export const OWN_MAP_SHA256 = 'd1b234b20d67b4beecbe85873093ffd92c1146c8af69555c823db99cbafb162a';
export const MOVE_KEY = 'old-map-move';
/** A room that was being made while the move ran can reach the database this long after it. */
const LATE_MS = 60_000;

export interface MoveRecord {
  /**
   * 'moving' from before the first change until every room is on the copy, then 'moved'. 'returning' while somebody
   * puts them back, then 'back', which keeps them there.
   */
  state: 'moving' | 'moved' | 'returning' | 'back';
  /** When the move began, and when this state was written. */
  since: string;
  at: string;
  rooms: string[];
  /** Those of `rooms` written down and not yet switched. Only these, and rooms not written down, are still to move. */
  pending: string[];
  /** When every room was first on the copy. */
  movedAt?: string;
}

type Db = Prisma.TransactionClient;

/**
 * The record and every room switch are read and written under this lock, so that Orbit servers starting side by side and
 * the way back take turns. Held until the transaction ends.
 */
const lock = (tx: Db) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${MOVE_KEY}, 0))`;

export async function moveRecord(db: Db = prisma): Promise<MoveRecord | null> {
  const row = await db.appSetting.findUnique({ where: { key: MOVE_KEY } });
  return (row?.value as unknown as MoveRecord | undefined) ?? null;
}

/** Writes the record, and whatever goes with it, from what it says at this moment. Null from `change` leaves all alone. */
async function updateRecord(change: (record: MoveRecord | null, tx: Db) => Promise<Omit<MoveRecord, 'at'> | null>) {
  return prisma.$transaction(async (tx) => {
    await lock(tx);
    const next = await change(await moveRecord(tx), tx);
    if (!next) return null;
    const value = { ...next, at: new Date().toISOString() };
    await tx.appSetting.upsert({ where: { key: MOVE_KEY }, create: { key: MOVE_KEY, value }, update: { value } });
    return value;
  });
}

/** Those of these rooms that are still on the old map: one that has since been given another is its owner's. */
async function stillOld(db: Db, ids: string[]) {
  if (!ids.length) return [];
  const rooms = await db.room.findMany({ where: { id: { in: ids }, mapUrl: OLD_MAP }, select: { id: true } });
  return rooms.map((room) => room.id);
}

/** Still being moved onto the copy: nobody has asked for the rooms back. */
const forwards = (record: MoveRecord | null) => record?.state === 'moving' || record?.state === 'moved';

async function bytes(url: string): Promise<Buffer | null> {
  try {
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(20_000) });
    return response.ok ? Buffer.from(await response.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

/** Why a room's map cannot be switched yet, either way, or null: a switch must not drop what somebody just built. */
async function storageProblem(): Promise<string | null> {
  const storage = process.env.PUBLIC_MAP_STORAGE_URL;
  if (!storage || (await storageKeepsEdits(storage))) return null;
  return 'map storage does not yet keep unsaved edits through a map switch (it needs the newer game release)';
}

/** A room file with what a switch may add to it (empty lists of its own) left aside, and the link. */
function besidesTheLink(wam: Record<string, unknown>) {
  return { ...wam, mapUrl: null, vendor: wam.vendor ?? {}, metadata: wam.metadata ?? {} };
}

/** Why the copy cannot be moved onto yet, or null when it is all there. */
export async function copyProblem(sha256 = OWN_MAP_SHA256): Promise<string | null> {
  const file = await bytes(OWN_MAP);
  if (!file) return 'the copy is not published yet';
  if (createHash('sha256').update(file).digest('hex') !== sha256) return 'the file at the copy’s address is not the reviewed copy';
  const map = JSON.parse(file.toString('utf8')) as { tilesets: { image: string }[]; properties?: { name: string; value: unknown }[] };
  const files = [
    ...map.tilesets.map((tileset) => tileset.image),
    ...(map.properties ?? []).filter((property) => property.name === 'script' || property.name === 'mapImage').map((property) => String(property.value)),
  ];
  const queue = [...new Set(files)];
  let problem: string | null = null;
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      for (let name = queue.shift(); name && !problem; name = queue.shift()) {
        const [own, old] = await Promise.all([bytes(new URL(name, OWN_MAP).href), bytes(new URL(name, OLD_MAP).href)]);
        if (!own) problem = `${name} does not load from the copy`;
        else if (old && !own.equals(old)) problem = `${name} differs from the old map’s`;
      }
    }),
  );
  return problem;
}

const roomsSelect = {
  id: true,
  slug: true,
  wamUrl: true,
  worldId: true,
  world: { select: { slug: true, universe: { select: { slug: true } } } },
} as const;

interface MovingRoom {
  id: string;
  slug: string;
  wamUrl: string | null;
  worldId: string;
  world: { slug: string; universe: { slug: string } };
}

/** The room's file says what its row says, after a switch that did not go through. */
async function reconcile(roomId: string, path: string) {
  const { PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: token } = process.env;
  await prisma.$transaction(
    async (tx) => {
      await lock(tx);
      // Locks the row, so that a switch in the room's settings cannot slip between the read and the write.
      const [row] = await tx.$queryRaw<{ map_url: string | null }[]>`SELECT map_url FROM rooms WHERE id = ${roomId} FOR UPDATE`;
      if (row?.map_url) await patchWamMapUrl(storage as string, path, row.map_url, token as string, Date.now() + 15_000);
    },
    { timeout: 20_000 },
  );
}

/**
 * One room from one map to the other, like a switch in its settings: the row and the room's saved file together, or
 * neither. False when the room has since been given another map, or the move has been turned around: it is left alone.
 */
async function switchRoom(room: MovingRoom, from: string, to: string): Promise<boolean> {
  const { PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: token } = process.env;
  const play = configuredPlayUrl();
  // Set once the file may have been written.
  let written: string | null = null;
  try {
    return await prisma.$transaction(
      async (tx) => {
        await lock(tx);
        const record = await moveRecord(tx);
        if (to === OWN_MAP ? !forwards(record) : record?.state !== 'returning') return false;
        const deadline = Date.now() + 19_000;
        const changed = await tx.room.updateMany({ where: { id: room.id, mapUrl: from, slug: room.slug, worldId: room.worldId }, data: { mapUrl: to } });
        // Done with: moved now (rolled back with the switch if it fails), or given another map meanwhile. A room
        // renamed meanwhile is still on the old map, and stays to be moved.
        const stays = !changed.count && (await stillOld(tx, [room.id])).length > 0;
        if (to === OWN_MAP && record && !stays) {
          const value = { ...record, pending: record.pending.filter((id) => id !== room.id) };
          await tx.appSetting.update({ where: { key: MOVE_KEY }, data: { value } });
        }
        if (!changed.count) return false;
        if (!storage || !token || !play) return true; // Without map storage the game opens the row's link.
        const { world } = room;
        if (!(await lockRoomParents(tx, room.worldId, world.universe.slug, world.slug))) throw new Error('The world address changed while moving');
        const addresses = roomWamAddresses(storage, new URL(play).hostname, world.universe.slug, world.slug, room.slug, room.wamUrl);
        const target = await findSwitchTarget(storage, token, addresses, deadline);
        // Never visited: there is no file to change, and the first visit makes it with the new link.
        if (!target || !(await checkWamExistsDirect(storage, target.path, token, deadline))) return true;
        const before = (await readStoredWam(target.url, token, deadline)) as Record<string, unknown>;
        written = target.path;
        if (!(await patchWamMapUrl(storage, target.path, to, token, deadline))) return true;
        const after = (await readStoredWam(target.url, token, deadline)) as Record<string, unknown>;
        // Something else changed the file in the same moment: leave the room as it was and try again another time.
        if (!isDeepStrictEqual(besidesTheLink(after), besidesTheLink(before)) || after.mapUrl !== to) {
          throw new Error('The room’s file did not read the same after the move');
        }
        return true;
      },
      { timeout: 20_000 },
    );
  } catch (error) {
    if (written) {
      await reconcile(room.id, written).catch((failure) => {
        console.error('[OldMap] Could not put a room’s file in step with its row; the next try does:', room.id, failure);
        Sentry.captureException(failure, { extra: { roomId: room.id } });
      });
    }
    throw error;
  }
}

/** The four old entries: these names on either map, whatever their templates are called. */
async function oldEntries() {
  return prisma.roomTemplateMap.findMany({
    where: { mapUrl: { in: [OLD_MAP, OWN_MAP] }, slug: { in: ['standard', 'support-desk', 'lounge', 'classroom'] } },
    select: { id: true, mapUrl: true },
  });
}

/** `moved` is set when some rooms did move before it could not go on. */
export type MoveResult = { done: true; rooms: number } | { done: false; why: string; moved?: number };

async function switchRooms(rooms: MovingRoom[], from: string, to: string) {
  let switched = 0;
  let failed = 0;
  for (const room of rooms) {
    try {
      if (await switchRoom(room, from, to)) switched += 1;
    } catch (error) {
      // One room that will not go must not keep the others back.
      failed += 1;
      console.error('[OldMap] Could not move a room; it stays where it was for now:', room.id, error);
      Sentry.captureException(error, { extra: { roomId: room.id } });
    }
  }
  return { switched, failed };
}

/** Moves every room of the four old entries onto our copy. Safe to run again, and beside itself: it does what is left. */
export async function moveOldMapRooms(sha256 = OWN_MAP_SHA256): Promise<MoveResult> {
  const start = await moveRecord();
  if (start && !forwards(start)) return { done: true, rooms: 0 };
  const entries = await oldEntries();
  const onOld = entries.filter((entry) => entry.mapUrl === OLD_MAP);
  if (!entries.length || (!start && !onOld.length)) return { done: true, rooms: 0 };
  const ids = entries.map((entry) => entry.id);

  // What is left: rooms written down and not yet switched, and rooms not written down. Once all are moved, the latter
  // only if made while the move ran. A room that did move and was pointed at the old page again is its owner's choice.
  const left = async () => {
    const record = await moveRecord();
    const unwritten: Prisma.RoomWhereInput = { id: { notIn: record?.rooms ?? [] } };
    if (record?.state === 'moved') {
      const until = Date.parse(record.movedAt ?? record.at) + LATE_MS;
      unwritten.createdAt = { gte: new Date(Date.parse(record.since) - LATE_MS), lte: new Date(until) };
    }
    return prisma.room.findMany({
      where: { mapUrl: OLD_MAP, OR: [{ id: { in: record?.pending ?? [] } }, { ...unwritten, templateMapId: { in: ids } }] },
      select: roomsSelect,
    });
  };

  const rooms = await left();
  if (start?.state === 'moved' && !rooms.length) return { done: true, rooms: 0 };
  const problem = await copyProblem(sha256);
  if (problem) return { done: false, why: problem };
  const since = start?.since ?? new Date().toISOString();
  // Written before anything changes, so that an Orbit that stops part way goes on next time and can still move them
  // back. New rooms open the copy from here on.
  const begin = (found: MovingRoom[]) =>
    updateRecord(async (record, tx) => {
      if (record && !forwards(record)) return null;
      await tx.roomTemplateMap.updateMany({ where: { id: { in: onOld.map((entry) => entry.id) }, mapUrl: OLD_MAP }, data: { mapUrl: OWN_MAP } });
      const ids = found.map((room) => room.id);
      return {
        ...record,
        state: record?.state ?? 'moving',
        since: record?.since ?? since,
        rooms: [...new Set([...(record?.rooms ?? []), ...ids])],
        pending: await stillOld(tx, [...new Set([...(record?.pending ?? []), ...ids])]),
      };
    });

  let switched = 0;
  let failed = 0;
  // Twice: a room can be made from one of these entries while the others are moving.
  for (const found of [rooms, null]) {
    const batch = found ?? (await left());
    if (found === null && !batch.length) break;
    // Before every batch that switches anything: the first look may have found no room at all.
    const unsafe = batch.length ? await storageProblem() : null;
    if (unsafe) return { done: false, why: unsafe, ...(switched ? { moved: switched } : {}) };
    if (!(await begin(batch))) return { done: true, rooms: switched }; // Turned around meanwhile.
    const result = await switchRooms(batch, OLD_MAP, OWN_MAP);
    switched += result.switched;
    failed += result.failed;
    if (result.failed) break;
  }
  if (failed) return { done: false, why: `${failed} of ${switched + failed} rooms could not be moved` };
  const done = await updateRecord(async (record, tx) =>
    record && forwards(record)
      ? { ...record, state: 'moved', movedAt: record.movedAt ?? new Date().toISOString(), pending: await stillOld(tx, record.pending) }
      : null,
  );
  // A room renamed just as it was being switched is still on the old map: not done until it has moved too.
  if (done?.pending.length) return { done: false, why: `${done.pending.length} rooms are still to move` };
  if (done) console.info(`[OldMap] ${done.rooms.length} rooms now open our own copy of the old map`);
  return { done: true, rooms: switched };
}

/** The way back: the same rooms onto the old page again, and they stay there. */
export async function moveOldMapRoomsBack(): Promise<MoveResult> {
  const nothing: MoveResult = { done: false, why: 'there is nothing to move back' };
  const record = await moveRecord();
  if (!record || record.state === 'back') return nothing;
  const roomsOn = (mapUrl: string, ids: string[]) => prisma.room.findMany({ where: { id: { in: ids }, mapUrl }, select: roomsSelect });
  const touches = (await roomsOn(OWN_MAP, record.rooms)).length + (await roomsOn(OLD_MAP, record.pending)).length;
  const problem = touches ? await storageProblem() : null;
  if (problem) return { done: false, why: problem };

  // From here the move onto the copy stops, also one that is running on another server.
  const turned = await updateRecord(async (now) => (now && now.state !== 'back' ? { ...now, state: 'returning' } : null));
  if (!turned) return nothing;
  // A switch onto the copy that the server did not live through leaves the room's file on the copy while its row still
  // says the old map. Every such room is still in `pending`, written before its file could be: put the file in step.
  const unfinished = await roomsOn(OLD_MAP, turned.pending);
  const healed = await switchRooms(unfinished, OLD_MAP, OLD_MAP);
  if (healed.switched < unfinished.length) {
    return { done: false, why: `${unfinished.length - healed.switched} rooms are still to move back` };
  }
  let switched = 0;
  // Twice: a room renamed while it was being switched is read again under its new address.
  for (let pass = 0; pass < 2; pass += 1) {
    const rooms = await roomsOn(OWN_MAP, turned.rooms);
    const result = await switchRooms(rooms, OWN_MAP, OLD_MAP);
    switched += result.switched;
    if (result.failed) return { done: false, why: `${result.failed} of ${rooms.length} rooms could not be moved back`, moved: switched };
  }
  const back = await updateRecord(async (now, tx) => {
    // Still 'returning' while any of them is on the copy, so that asking again takes it back too.
    if (!now || (await tx.room.count({ where: { id: { in: now.rooms }, mapUrl: OWN_MAP } }))) return null;
    const entries = await oldEntries();
    await tx.roomTemplateMap.updateMany({ where: { id: { in: entries.map((entry) => entry.id) } }, data: { mapUrl: OLD_MAP } });
    return { ...now, state: 'back' };
  });
  if (!back) return { done: false, why: 'some rooms are still to move back', moved: switched };
  return { done: true, rooms: switched };
}

const AGAIN_MS = 10 * 60 * 1000;

/** How long until a room made while the move ran can no longer arrive; nothing once that has passed. */
async function lastSweepIn(): Promise<number> {
  const record = await moveRecord();
  if (record?.state !== 'moved') return 0;
  return Math.max(0, Date.parse(record.movedAt ?? record.at) + LATE_MS + 5_000 - Date.now());
}

/**
 * From server start: try now, then every ten minutes until it is done, and once more when no room made meanwhile can
 * still be on its way. Never takes the server down.
 */
export function startOldMapMove(sha256 = OWN_MAP_SHA256) {
  const again = (ms: number) => setTimeout(() => void attempt(), ms).unref?.();
  const attempt = async () => {
    try {
      const result = await moveOldMapRooms(sha256);
      if (result.done) {
        const wait = await lastSweepIn();
        if (wait) again(wait);
        return;
      }
      console.warn(`[OldMap] Not moved yet: ${result.why}. Trying again in ten minutes.`);
    } catch (error) {
      console.error('[OldMap] The move failed; trying again in ten minutes:', error);
    }
    again(AGAIN_MS);
  };
  void attempt();
}

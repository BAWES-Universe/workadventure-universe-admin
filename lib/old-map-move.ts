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
import * as Sentry from '@sentry/nextjs';
import { prisma } from './db';
import { lockRoomParents, patchWamMapUrl, readStoredWam, storageKeepsEdits } from './map-storage';
import { OLD_MAP, OWN_MAP } from './old-map';
import { configuredPlayUrl, findSwitchTarget, roomWamAddresses } from './room-wam';

export { OLD_MAP, OWN_MAP };
/** The reviewed copy (universe-maps #30). Another file at that address is not the copy, and nothing moves onto it. */
export const OWN_MAP_SHA256 = 'd1b234b20d67b4beecbe85873093ffd92c1146c8af69555c823db99cbafb162a';
export const MOVE_KEY = 'old-map-move';

export interface MoveRecord {
  /** 'moved' once all are on the copy; 'back' once somebody put them back, which keeps them there. */
  state: 'moved' | 'back';
  at: string;
  rooms: string[];
}

export async function moveRecord(): Promise<MoveRecord | null> {
  const row = await prisma.appSetting.findUnique({ where: { key: MOVE_KEY } });
  return (row?.value as unknown as MoveRecord | undefined) ?? null;
}

async function saveRecord(record: MoveRecord) {
  const value = { ...record };
  await prisma.appSetting.upsert({ where: { key: MOVE_KEY }, create: { key: MOVE_KEY, value }, update: { value } });
}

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

/**
 * One room from one map to the other, like a switch in its settings: the row and the room's saved file together, or
 * neither. False when the room has since been given another map, which is left alone.
 */
async function switchRoom(room: MovingRoom, from: string, to: string): Promise<boolean> {
  const { PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: token } = process.env;
  const play = configuredPlayUrl();
  return prisma.$transaction(
    async (tx) => {
      const deadline = Date.now() + 19_000;
      const changed = await tx.room.updateMany({ where: { id: room.id, mapUrl: from, slug: room.slug, worldId: room.worldId }, data: { mapUrl: to } });
      if (!changed.count) return false;
      if (!storage || !token || !play) return true; // Without map storage the game opens the row's link.
      const { world } = room;
      if (!(await lockRoomParents(tx, room.worldId, world.universe.slug, world.slug))) throw new Error('The world address changed while moving');
      const addresses = roomWamAddresses(storage, new URL(play).hostname, world.universe.slug, world.slug, room.slug, room.wamUrl);
      const target = await findSwitchTarget(storage, token, addresses, deadline);
      if (!target) return true; // Never visited: the first visit makes its file with the new link.
      const before = (await readStoredWam(target.url, token, deadline)) as Record<string, unknown>;
      if (!(await patchWamMapUrl(storage, target.path, to, token, deadline))) return true;
      const after = (await readStoredWam(target.url, token, deadline)) as Record<string, unknown>;
      if (!isDeepStrictEqual(besidesTheLink(after), besidesTheLink(before)) || after.mapUrl !== to) {
        // Something else changed the file in the same moment. Put the link back and try again another time.
        await patchWamMapUrl(storage, target.path, from, token, deadline);
        throw new Error('The room’s file did not read the same after the move');
      }
      return true;
    },
    { timeout: 20_000 },
  );
}

/** The four old entries: these names on the old map, whatever their templates are called. */
async function oldEntries(mapUrl: string) {
  return prisma.roomTemplateMap.findMany({
    where: { mapUrl, slug: { in: ['standard', 'support-desk', 'lounge', 'classroom'] } },
    select: { id: true },
  });
}

/** `moved` is set when some rooms did move before it could not go on. */
export type MoveResult = { done: true; rooms: number } | { done: false; why: string; moved?: number };

/** Moves every room of the four old entries onto our copy. Safe to run again: it does what is left. */
export async function moveOldMapRooms(sha256 = OWN_MAP_SHA256): Promise<MoveResult> {
  if (await moveRecord()) return { done: true, rooms: 0 };
  const entries = await oldEntries(OLD_MAP);
  if (!entries.length) return { done: true, rooms: 0 };
  const ids = entries.map((entry) => entry.id);
  const rooms = await prisma.room.findMany({ where: { templateMapId: { in: ids }, mapUrl: OLD_MAP }, select: roomsSelect });
  const problem = await copyProblem(sha256);
  if (problem) return { done: false, why: problem };
  const unsafe = rooms.length ? await storageProblem() : null;
  if (unsafe) return { done: false, why: unsafe };

  const moved: string[] = [];
  let failed = 0;
  for (const room of rooms) {
    try {
      if (await switchRoom(room, OLD_MAP, OWN_MAP)) moved.push(room.id);
    } catch (error) {
      failed += 1;
      console.error('[OldMap] Could not move a room; it stays on the old map for now:', room.id, error);
      Sentry.captureException(error, { extra: { roomId: room.id } });
    }
  }
  if (failed) return { done: false, why: `${failed} of ${rooms.length} rooms could not be moved` };
  await prisma.roomTemplateMap.updateMany({ where: { id: { in: ids }, mapUrl: OLD_MAP }, data: { mapUrl: OWN_MAP } });
  // Rooms moved by an earlier, partly failed run are on the copy already and belong in the record too.
  const all = await prisma.room.findMany({ where: { templateMapId: { in: ids }, mapUrl: OWN_MAP }, select: { id: true } });
  await saveRecord({ state: 'moved', at: new Date().toISOString(), rooms: all.map((room) => room.id) });
  console.info(`[OldMap] ${all.length} rooms now open our own copy of the old map`);
  return { done: true, rooms: moved.length };
}

/** The way back: the same rooms onto the old page again, and they stay there. */
export async function moveOldMapRoomsBack(): Promise<MoveResult> {
  const record = await moveRecord();
  if (record?.state !== 'moved') return { done: false, why: 'there is nothing to move back' };
  const rooms = await prisma.room.findMany({ where: { id: { in: record.rooms }, mapUrl: OWN_MAP }, select: roomsSelect });
  const problem = rooms.length ? await storageProblem() : null;
  if (problem) return { done: false, why: problem };
  let back = 0;
  let failed = 0;
  for (const room of rooms) {
    try {
      if (await switchRoom(room, OWN_MAP, OLD_MAP)) back += 1;
    } catch (error) {
      // One room that will not go must not keep the others on the copy.
      failed += 1;
      console.error('[OldMap] Could not move a room back:', room.id, error);
      Sentry.captureException(error, { extra: { roomId: room.id } });
    }
  }
  if (failed) return { done: false, why: `${failed} of ${rooms.length} rooms could not be moved back`, moved: back };
  const entries = await oldEntries(OWN_MAP);
  await prisma.roomTemplateMap.updateMany({ where: { id: { in: entries.map((entry) => entry.id) } }, data: { mapUrl: OLD_MAP } });
  await saveRecord({ ...record, state: 'back', at: new Date().toISOString() });
  return { done: true, rooms: back };
}

const AGAIN_MS = 10 * 60 * 1000;

/** From server start: try now, then every ten minutes until it is done. Never takes the server down. */
export function startOldMapMove() {
  const attempt = async () => {
    try {
      const result = await moveOldMapRooms();
      if (result.done) return;
      console.warn(`[OldMap] Not moved yet: ${result.why}. Trying again in ten minutes.`);
    } catch (error) {
      console.error('[OldMap] The move failed; trying again in ten minutes:', error);
    }
    setTimeout(() => void attempt(), AGAIN_MS).unref?.();
  };
  void attempt();
}

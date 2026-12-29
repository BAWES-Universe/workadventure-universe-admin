import type { Built } from './built-address';
import type { Prisma, PrismaClient, Room } from '@prisma/client';

/**
 * Map Storage Integration
 * 
 * Functions for interacting with map-storage service to manage WAM files.
 * WAM files are created via PUT method and reference external TMJ URLs.
 */

/**
 * WAM File Format
 */
export interface WAMFileFormat {
  version: string;
  mapUrl: string; // External TMJ URL (absolute)
  entities: Record<string, unknown>;
  areas: unknown[];
  entityCollections: Array<{
    url: string;
    type: string;
  }>;
  metadata?: Record<string, unknown>;
}

/**
 * Maps Cache File Format (response from GET /maps)
 */
interface MapsCacheFileFormat {
  version: string;
  maps: Record<string, {
    mapUrl?: string;
    metadata?: Record<string, unknown>;
  }>;
}

/**
 * Constructs the WAM file URL in map-storage
 * Format: {publicMapStorageUrl}/{domain}/{universe}/{world}/{room}/map.wam
 */
export function getWamUrl(
  domain: string,
  universe: string,
  world: string,
  room: string,
  publicMapStorageUrl: string
): string {
  const wamPath = getWamPath(domain, universe, world, room);
  // Remove trailing slash from publicMapStorageUrl if present
  const baseUrl = publicMapStorageUrl.replace(/\/$/, '');
  return `${baseUrl}/${wamPath}`;
}

/**
 * Constructs the WAM file path (without base URL)
 * Format: {domain}/{universe}/{world}/{room}/map.wam
 */
export function getWamPath(
  domain: string,
  universe: string,
  world: string,
  room: string
): string {
  if (![domain, universe, world, room].every(validWamSegment)) throw new Error('Invalid room address.');
  return `${domain}/${universe}/${world}/${room}/map.wam`;
}

// A privileged storage request must stay inside its authorized room, even for older rows.
export function validWamSegment(slug: string): boolean {
  return !!slug && slug !== '.' && !slug.includes('..') && !/[\\/#?%\t\r\n]/.test(slug);
}

// Only a .wam path is looked up as sent. map-storage decodes any other, so encode once more to reach the same file.
function asLookedUp(url: string) {
  const address = new URL(url);
  if (!address.pathname.endsWith('.wam')) {
    address.pathname = address.pathname.replace(/%/g, '%25').replace(/\+/g, '%2B');
  }
  return address.href;
}

// A redirect to a 404 is not evidence that the file at the original address is missing.
function storageFetch(url: string, apiToken: string, init: RequestInit, deadline?: number) {
  const timeout = deadline === undefined ? 5_000 : Math.min(5_000, deadline - Date.now());
  if (timeout <= 0) throw new DOMException('Map storage deadline expired', 'TimeoutError');
  return fetch(url, {
    ...init,
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
    headers: { Authorization: `Bearer ${apiToken}`, ...init.headers },
  });
}

// map-storage is an Express app. A proxy that has no route to it can answer 404 too, which says nothing about the file.
function answeredByMapStorage(response: Response) {
  return !!response.headers.get('x-powered-by')?.includes('Express');
}

/** A direct 404 from map-storage is the only negative answer. Any other failure is indeterminate. */
export async function checkWamExistsDirect(
  publicMapStorageUrl: string,
  wamPath: string,
  apiToken: string,
  deadline?: number
): Promise<boolean> {
  const baseUrl = publicMapStorageUrl.replace(/\/$/, '');
  const address = asLookedUp(`${baseUrl}/${wamPath}`);
  const head = () => storageFetch(address, apiToken, { method: 'HEAD' }, deadline);
  let response = await head();
  if (response.status === 404) {
    if (answeredByMapStorage(response)) return false;
    // Either something in front answered, or it strips the header. Have the service identify itself, then ask again.
    const ping = await storageFetch(`${baseUrl}/ping`, apiToken, { method: 'GET' }, deadline);
    if (!ping.ok || (await ping.text()).trim() !== 'pong') {
      throw new Error('WAM check failed (the HTTP 404 did not come from map-storage)');
    }
    response = await head();
    if (response.status === 404) return false;
  }
  if (!response.ok) throw new Error(`WAM check failed (HTTP ${response.status})`);
  return true;
}

export async function listStoredMaps(publicMapStorageUrl: string, apiToken: string): Promise<MapsCacheFileFormat['maps']> {
  const response = await storageFetch(`${publicMapStorageUrl.replace(/\/$/, '')}/maps`, apiToken, { method: 'GET' });
  if (!response.ok) throw new Error(`Map list failed (HTTP ${response.status})`);
  return ((await response.json()) as MapsCacheFileFormat).maps;
}

/** The list can be stale after a restart. A hit avoids a second request, a miss must be verified. */
export async function safeWamExists(
  publicMapStorageUrl: string,
  wamPath: string,
  apiToken: string
): Promise<boolean> {
  const maps = await listStoredMaps(publicMapStorageUrl, apiToken);
  if (maps[wamPath] !== undefined) return true;
  return checkWamExistsDirect(publicMapStorageUrl, wamPath, apiToken);
}

async function readWam(url: string, param: string, apiToken: string, deadline?: number) {
  const check = new URL(asLookedUp(url));
  check.searchParams.set(param, crypto.randomUUID());
  const readback = await storageFetch(check.href, apiToken, { method: 'GET' }, deadline);
  if (!readback.ok) throw new Error(`Map confirmation failed (HTTP ${readback.status})`);
  return readback.json();
}

// Bypass CDN and editor memory: what is read is what is stored.
export const readStoredWam = (url: string, apiToken: string, deadline?: number) =>
  readWam(url, '_wamCheck', apiToken, deadline);

// As a visitor gets it: the editor's copy while a room is being edited, which can be seconds ahead of the stored file.
export const readLiveWam = (url: string, apiToken: string, deadline?: number) => readWam(url, '_', apiToken, deadline);

/**
 * Nobody has built in this file: no areas, objects or room settings, and no editor change. A room that someone
 * emptied keeps the id of the last change, so it is not blank and an older furnished copy does not replace it.
 */
export function isBlankWam(wam: unknown): boolean {
  const { areas, entities, settings, lastCommandId } = (wam ?? {}) as Record<string, unknown>;
  return !lastCommandId && [areas, entities, settings].every(part => !part || Object.keys(part).length === 0);
}

// A durable confirmation, including after a lost reply.
export async function storedMapMatches(url: string, mapUrl: string, apiToken: string, deadline?: number) {
  const stored = (await readStoredWam(url, apiToken, deadline))?.mapUrl;
  if (typeof stored !== 'string' || !stored) throw new Error('Map confirmation has no selection');
  return stored === mapUrl;
}

/** Keep all editor data, including changes made between the existence check and the patch. */
export async function patchWamMapUrl(
  publicMapStorageUrl: string,
  wamPath: string,
  mapUrl: string,
  apiToken: string,
  deadline?: number
): Promise<boolean> {
  // Rooms that have never been visited get their file from the first visit.
  if (!(await checkWamExistsDirect(publicMapStorageUrl, wamPath, apiToken, deadline))) return false;
  const url = `${publicMapStorageUrl.replace(/\/$/, '')}/${wamPath}`;
  // A slow row lock or HEAD can leave less than a full request. Keep a second to confirm a lost reply.
  const patchDeadline = deadline === undefined ? undefined : deadline - 1_000;
  if (patchDeadline !== undefined && patchDeadline <= Date.now()) {
    throw new DOMException('Insufficient time to confirm a map switch', 'TimeoutError');
  }
  try {
    const response = await storageFetch(url, apiToken, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json-patch+json' },
      body: JSON.stringify([{ op: 'replace', path: '/mapUrl', value: mapUrl }]),
    }, patchDeadline);
    if (!response.ok) throw new Error(`Map link update failed (HTTP ${response.status})`);
  } catch (error) {
    // A lost reply can follow a committed PATCH. Verify the actual WAM, never the list,
    // before deciding whether to roll back the room. Never send a compensating write.
    if (!(await storedMapMatches(url, mapUrl, apiToken, deadline))) throw error;
  }
  return true;
}

export interface WamOwner { roomId: string; worldId: string }

export async function wamBelongsTo(url: string, owner: WamOwner, apiToken: string, deadline?: number) {
  const stored = (await readStoredWam(url, apiToken, deadline))?.vendor?.orbit;
  return stored?.roomId === owner.roomId && stored?.worldId === owner.worldId;
}

/**
 * Moves everything in one storage folder to another. map-storage writes waiting edits into their files first, and
 * merges into a folder that already holds some of the same files, which finishes a move that was cut off. Throws when
 * the outcome is not known.
 */
export async function moveFolder(
  publicMapStorageUrl: string, source: string, destination: string, apiToken: string
): Promise<'moved' | 'nothing' | 'taken'> {
  const key = (path: string) => new URL(`http://key/${path}`).pathname.slice(1);
  const response = await fetch(`${publicMapStorageUrl.replace(/\/$/, '')}/move`, {
    method: 'POST',
    cache: 'no-store',
    redirect: 'error',
    // A folder is moved file by file, which takes longer than one file does.
    signal: AbortSignal.timeout(60_000),
    headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: key(source), destination: key(destination), merge: true }),
  });
  if (response.ok) return 'moved';
  if (response.status === 404 && await response.text() === 'Source does not exist!') return 'nothing';
  if (response.status === 409) return 'taken';
  throw new Error(`Map folder move failed (HTTP ${response.status})`);
}

/** map-storage renames the file. Nothing is deleted. */
export async function moveWam(publicMapStorageUrl: string, source: string, destination: string, apiToken: string) {
  // map-storage names a file by the encoded path of the request that made it: a space is %20 there.
  const key = (path: string) => new URL(`http://key/${path}`).pathname.slice(1);
  try {
    const response = await storageFetch(`${publicMapStorageUrl.replace(/\/$/, '')}/move`, apiToken, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: key(source), destination: key(destination) }),
    });
    if (!response.ok) throw new Error(`Map move failed (HTTP ${response.status})`);
  } catch (error) {
    // map-storage rebuilds its map list before answering, so a lost or slow reply can follow a finished move.
    if (await checkWamExistsDirect(publicMapStorageUrl, source, apiToken).catch(() => true)) throw error;
  }
}

// What a new address would leave behind. A megaphone switched off again, or details left empty, are nothing.
export function builtIn(wam: unknown): Built | undefined {
  const { areas, entities, settings, metadata, vendor } = (wam ?? {}) as {
    areas?: unknown; entities?: unknown; settings?: { megaphone?: { enabled?: boolean } } & Record<string, unknown>;
    metadata?: Record<string, unknown> | null; vendor?: { tags?: unknown[] } | null;
  };
  // A room someone emptied has nothing left to lose, although it keeps the id of the last change.
  if (!isBlankWam({ areas, entities })) return 'content';
  const { megaphone, ...otherSettings } = settings ?? {};
  const typed = [metadata?.name, metadata?.description, metadata?.thumbnail, metadata?.copyright, vendor?.tags?.length];
  if (megaphone?.enabled || Object.keys(otherSettings).length || typed.some(Boolean)) return 'settings';
}

/**
 * Where a room's map sits while it is moved off its address. The name is the record of the move: if it is interrupted,
 * whoever looks at the address next finds the file there and puts it back.
 */
export const setAsidePath = (wamPath: string, roomId: string) => `${wamPath}.left-${roomId}`;

/** The map set aside for this room at this address, if there is one, and what is built in it. */
export async function readSetAside(
  publicMapStorageUrl: string, wamPath: string, roomId: string, apiToken: string, deadline?: number
): Promise<{ built?: Built } | undefined> {
  const aside = setAsidePath(wamPath, roomId);
  if (!await checkWamExistsDirect(publicMapStorageUrl, aside, apiToken, deadline)) return;
  const url = `${publicMapStorageUrl.replace(/\/$/, '')}/${aside}`;
  return { built: builtIn(await readStoredWam(url, apiToken, deadline)) };
}

/**
 * Whether map-storage writes waiting edits into a file before it moves it. The version that does (the one shipped
 * with game #2432) answers a move of nothing with "Source does not exist!". Older ones do not.
 */
export async function movesSaveFirst(publicMapStorageUrl: string, apiToken: string): Promise<boolean> {
  const nothing = `missing-${crypto.randomUUID()}/map.wam`;
  const response = await storageFetch(`${publicMapStorageUrl.replace(/\/$/, '')}/move`, apiToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: nothing, destination: `${nothing}.moved` }),
  });
  return response.status === 404 && (await response.text()) === 'Source does not exist!';
}

export class WamCreationRejected extends Error {}
export class WamAddressChanged extends Error {}

// A storage path includes both parent names. Check them after taking the room lock
// and keep them stable until the reservation or conditional create has committed.
export async function lockRoomParents(tx: Prisma.TransactionClient, worldId: string, universe: string, world: string) {
  const parents = await tx.$queryRaw<{ id: string }[]>`
    SELECT w.id FROM worlds w JOIN universes u ON u.id = w.universe_id
    WHERE w.id = ${worldId} AND w.slug = ${world} AND u.slug = ${universe}
    FOR SHARE OF w, u`;
  return parents.length > 0;
}

/** Stores a room's map link only while the address the file was found under still holds. */
export async function bindWam(
  db: PrismaClient, link: Parameters<PrismaClient['room']['update']>[0],
  worldId: string, universe: string, world: string
) {
  return db.$transaction(async tx => {
    // The room first, then its parents: the order a rename takes them in.
    const room = await tx.room.update(link);
    if (!await lockRoomParents(tx, worldId, universe, world)) throw new WamAddressChanged();
    return room;
  }, { timeout: 10_000 });
}

/** bindWam's check for a link the room already stores, without writing to the room. */
export async function confirmWam(
  db: PrismaClient, room: Pick<Room, 'id' | 'slug' | 'worldId'>, wamUrl: string, universe: string, world: string
) {
  await db.$transaction(async tx => {
    // Waits for a rename that holds the room, then reads what it left.
    const held = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM rooms
      WHERE id = ${room.id} AND slug = ${room.slug} AND world_id = ${room.worldId} AND wam_url = ${wamUrl}
      FOR SHARE`;
    if (!held.length || !await lockRoomParents(tx, room.worldId, universe, world)) throw new WamAddressChanged();
  }, { timeout: 10_000 });
}

// Called only after a direct 404. First visits and seed must both use the current
// selection, including a switch committed while the check was in flight.
export async function createWamFile(
  db: PrismaClient,
  room: Pick<Room, 'id' | 'worldId' | 'slug' | 'wamUrl'>,
  publicMapStorageUrl: string,
  wamPath: string,
  apiToken: string,
  playUrl: string,
  // The room's other storage paths, where an interrupted move may have left its map.
  alsoAt: string[] = []
): Promise<{ isPublic?: boolean }> {
  const address = `${publicMapStorageUrl.replace(/\/$/, '')}/${wamPath}`;
  const [, universe, world] = wamPath.split('/');
  const link = {
    where: {
      id: room.id, slug: room.slug, worldId: room.worldId,
      world: { slug: world, universe: { slug: universe } },
      OR: [{ wamUrl: room.wamUrl }, { wamUrl: address }],
    },
    data: { wamUrl: address },
  };
  let confirmed = false;
  // Read under the same lock as the selection: a switch can also have made the room private.
  let isPublic: boolean | undefined;
  try {
    await db.$transaction(async tx => {
      // Include the row lock wait and reserve the final second for the database commit.
      const deadline = Date.now() + 9_000;
      const current = await tx.room.update({ ...link, select: { mapUrl: true, isPublic: true } });
      isPublic = current.isPublic;
      if (!await lockRoomParents(tx, room.worldId, universe, world)) throw new WamAddressChanged();
      // A move that was interrupted may have left the room's own map aside. It comes back instead of a new one.
      let aside: string | undefined;
      for (const path of [wamPath, ...alsoAt]) {
        if ((await readSetAside(publicMapStorageUrl, path, room.id, apiToken, deadline))?.built) {
          aside = setAsidePath(path, room.id);
          break;
        }
      }
      if (aside) {
        await moveWam(publicMapStorageUrl, aside, wamPath, apiToken);
        if (current.mapUrl) {
          try {
            // Ends early enough to move the file back if the store does not take the change.
            await patchWamMapUrl(publicMapStorageUrl, wamPath, current.mapUrl, apiToken, deadline - 2_000);
          } catch (error) {
            // Aside again, so that the next visit restores it and writes the selection again.
            await moveWam(publicMapStorageUrl, wamPath, aside, apiToken).catch(moveError =>
              console.error('A restored room map kept its old map link:', wamPath, moveError));
            throw new WamCreationRejected(`Could not select the map of a restored room: ${String(error)}`);
          }
        }
        confirmed = true;
      } else if (current.mapUrl) {
        await putNewWam(publicMapStorageUrl, wamPath, current.mapUrl, apiToken, playUrl, deadline);
        confirmed = true; // Created or already present (412).
      }
    }, { timeout: 10_000 });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'P2025') throw error;
    if (error instanceof WamCreationRejected) {
      // Only a positive check can override a refusal. An inconclusive recheck must still invite retry.
      confirmed = await checkWamExistsDirect(publicMapStorageUrl, wamPath, apiToken).catch(() => false);
    }
    if (!confirmed) throw error;
    // The database rolled back, but the file exists. Repair the same room without another PUT.
    isPublic = (await bindWam(db, link, room.worldId, universe, world)).isPublic;
  }
  return { isPublic };
}

async function putNewWam(
  publicMapStorageUrl: string,
  wamPath: string,
  externalMapUrl: string,
  apiToken: string,
  playUrl: string,
  deadline: number
): Promise<void> {
  const wamFile: WAMFileFormat = {
    version: "2.0.0",
    mapUrl: externalMapUrl, // Points to external TMJ (e.g., GitHub Pages)
    entities: {},
    areas: [],
    entityCollections: [
      {
        url: `${playUrl}/collections/FurnitureCollection.json`,
        type: "file"
      },
      {
        url: `${playUrl}/collections/OfficeCollection.json`,
        type: "file"
      }
    ],
    metadata: {}
  };

  const url = `${publicMapStorageUrl.replace(/\/$/, '')}/${wamPath}`;
  const response = await storageFetch(url, apiToken, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'If-None-Match': '*' },
    body: JSON.stringify(wamFile),
  }, deadline);
  if (response.status === 412) return; // Another request created it first. Leave its contents alone.
  if ([400, 401, 403, 404, 405, 413, 415, 422].includes(response.status)) {
    throw new WamCreationRejected(`Map creation rejected (HTTP ${response.status})`);
  }
  if (!response.ok) throw new Error(`Failed to create WAM file (HTTP ${response.status})`);
  console.log(`Created WAM file at ${wamPath}`);
}

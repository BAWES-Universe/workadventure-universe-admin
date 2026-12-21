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

/** A direct 404 is the only negative answer. Any other failure is indeterminate. */
export async function checkWamExistsDirect(
  publicMapStorageUrl: string,
  wamPath: string,
  apiToken: string,
  deadline?: number
): Promise<boolean> {
  const url = `${publicMapStorageUrl.replace(/\/$/, '')}/${wamPath}`;
  const response = await storageFetch(url, apiToken, { method: 'HEAD' }, deadline);
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`WAM check failed (HTTP ${response.status})`);
  return true;
}

/** The list can be stale after a restart. A hit avoids a second request, a miss must be verified. */
export async function safeWamExists(
  publicMapStorageUrl: string,
  wamPath: string,
  apiToken: string
): Promise<boolean> {
  const baseUrl = publicMapStorageUrl.replace(/\/$/, '');
  const response = await storageFetch(`${baseUrl}/maps`, apiToken, { method: 'GET' });
  if (!response.ok) throw new Error(`Map list failed (HTTP ${response.status})`);
  const data = await response.json() as MapsCacheFileFormat;
  if (data.maps[wamPath] !== undefined) return true;
  return checkWamExistsDirect(baseUrl, wamPath, apiToken);
}

// Bypass CDN and editor memory for a durable confirmation, including after a lost reply.
export async function storedMapMatches(url: string, mapUrl: string, apiToken: string, deadline?: number) {
  const check = new URL(url);
  check.searchParams.set('_wamCheck', crypto.randomUUID());
  const readback = await storageFetch(check.href, apiToken, { method: 'GET' }, deadline);
  if (!readback.ok) throw new Error(`Map confirmation failed (HTTP ${readback.status})`);
  const stored = (await readback.json())?.mapUrl;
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

// Called only after a direct 404. First visits and seed must both use the current
// selection, including a switch committed while the check was in flight.
export async function createWamFile(
  db: PrismaClient,
  room: Pick<Room, 'id' | 'worldId' | 'slug' | 'wamUrl'>,
  publicMapStorageUrl: string,
  wamPath: string,
  apiToken: string,
  playUrl: string
): Promise<void> {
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
  try {
    await db.$transaction(async tx => {
      // Include the row lock wait and reserve the final second for the database commit.
      const deadline = Date.now() + 9_000;
      const current = await tx.room.update({ ...link, select: { mapUrl: true } });
      if (!await lockRoomParents(tx, room.worldId, universe, world)) throw new WamAddressChanged();
      if (current.mapUrl) {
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
    await db.room.update(link);
  }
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

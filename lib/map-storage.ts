import type { PrismaClient, Room } from '@prisma/client';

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

// A deleted room can leave its editor file behind. Do not bind a new room to that file.
export async function roomAddressConflict(universe: string, world: string, room: string) {
  if (![universe, world, room].every(validWamSegment)) return { status: 400, error: 'Invalid room address.' };
  const { PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: token, PLAY_URL: play } = process.env;
  if (!storage || !token || !play) return;
  try {
    const path = getWamPath(new URL(play).hostname, universe, world, room);
    if (await checkWamExistsDirect(storage, path, token)) {
      return { status: 409, error: 'This address already has a saved map. Choose another room address.' };
    }
  } catch (error) {
    console.warn('Could not check the new room address:', error);
    return { status: 503, error: 'Could not check this room address. Please try again.' };
  }
}

// A redirect to a 404 is not evidence that the file at the original address is missing.
function storageFetch(url: string, apiToken: string, init: RequestInit) {
  return fetch(url, {
    ...init,
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
    headers: { Authorization: `Bearer ${apiToken}`, ...init.headers },
  });
}

/** A direct 404 is the only negative answer. Any other failure is indeterminate. */
export async function checkWamExistsDirect(
  publicMapStorageUrl: string,
  wamPath: string,
  apiToken: string
): Promise<boolean> {
  const url = `${publicMapStorageUrl.replace(/\/$/, '')}/${wamPath}`;
  const response = await storageFetch(url, apiToken, { method: 'HEAD' });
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

/** Keep all editor data, including changes made between the existence check and the patch. */
export async function patchWamMapUrl(
  publicMapStorageUrl: string,
  wamPath: string,
  mapUrl: string,
  apiToken: string
): Promise<void> {
  // Rooms that have never been visited get their file from the first visit.
  if (!(await checkWamExistsDirect(publicMapStorageUrl, wamPath, apiToken))) return;
  const url = `${publicMapStorageUrl.replace(/\/$/, '')}/${wamPath}`;
  try {
    const response = await storageFetch(url, apiToken, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json-patch+json' },
      body: JSON.stringify([{ op: 'replace', path: '/mapUrl', value: mapUrl }]),
    });
    if (!response.ok) throw new Error(`Map link update failed (HTTP ${response.status})`);
  } catch (error) {
    // A lost reply can follow a committed PATCH. Verify the actual WAM, never the list,
    // before deciding whether to roll back the room. Never send a compensating write.
    const readback = await storageFetch(url, apiToken, { method: 'GET' });
    if (!readback.ok || (await readback.json())?.mapUrl !== mapUrl) throw error;
  }
}

export class WamCreationRejected extends Error {}

// Called only after a direct 404. First visits and seed must both use the current
// selection, including a switch committed while the check was in flight.
export async function createWamFile(
  db: PrismaClient,
  room: Pick<Room, 'id' | 'worldId' | 'slug'>,
  publicMapStorageUrl: string,
  wamPath: string,
  apiToken: string,
  playUrl: string
): Promise<void> {
  const address = `${publicMapStorageUrl.replace(/\/$/, '')}/${wamPath}`;
  const link = { where: { id: room.id, slug: room.slug, worldId: room.worldId }, data: { wamUrl: address } };
  let confirmed = false;
  try {
    await db.$transaction(async tx => {
      const current = await tx.room.update({ ...link, select: { mapUrl: true } });
      if (current.mapUrl) {
        await putNewWam(publicMapStorageUrl, wamPath, current.mapUrl, apiToken, playUrl);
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
  playUrl: string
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
  });
  if (response.status === 412) return; // Another request created it first. Leave its contents alone.
  if ([400, 401, 403, 404, 405, 413, 415, 422].includes(response.status)) {
    throw new WamCreationRejected(`Map creation rejected (HTTP ${response.status})`);
  }
  if (!response.ok) throw new Error(`Failed to create WAM file (HTTP ${response.status})`);
  console.log(`Created WAM file at ${wamPath}`);
}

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
  const wamPath = `${domain}/${universe}/${world}/${room}/map.wam`;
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
  return `${domain}/${universe}/${world}/${room}/map.wam`;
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
  const response = await storageFetch(url, apiToken, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json-patch+json' },
    body: JSON.stringify([{ op: 'replace', path: '/mapUrl', value: mapUrl }]),
  });
  if (!response.ok) throw new Error(`Map link update failed (HTTP ${response.status})`);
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
  try {
    await db.$transaction(async tx => {
      const current = await tx.room.update({
        where: { id: room.id, slug: room.slug, worldId: room.worldId },
        data: { wamUrl: address },
        select: { mapUrl: true },
      });
      if (current.mapUrl) {
        await putNewWam(publicMapStorageUrl, wamPath, current.mapUrl, apiToken, playUrl);
      }
    }, { timeout: 10_000 });
  } catch (error) {
    if (!(error instanceof WamCreationRejected)) throw error;
    // A competing creator may still have succeeded. Confirm absence again outside the lock.
    if (!(await checkWamExistsDirect(publicMapStorageUrl, wamPath, apiToken))) throw error;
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

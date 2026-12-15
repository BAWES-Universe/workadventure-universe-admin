/**
 * Map Storage Integration
 * 
 * Functions for interacting with map-storage service to manage WAM files.
 * WAM files are created via PUT method and reference external TMJ URLs.
 */

/**
 * Reads and patches give up after this long (they are harmless to abandon).
 *
 * Whole-file writes (PUT) are different: map-storage has no create-only write and cannot be told to stop an accepted
 * PUT, so a PUT is never abandoned by the client. The create lock is held until the PUT has finished or failed at the
 * connection, and the lock's transaction lasts longer than the HTTP client's own limits. Otherwise the lock could be
 * released while a delayed PUT is still on its way to overwrite a file another request created and people furnished
 * (CodeRabbit and the Opus read on Orbit #1116).
 */
export const MAP_STORAGE_REQUEST_TIMEOUT_MS = 8_000;
const storageFetch = (url: string, init: RequestInit) =>
  fetch(url, { ...init, signal: AbortSignal.timeout(MAP_STORAGE_REQUEST_TIMEOUT_MS) });
/** A whole-file write: no client time limit (see above). */
const storageWrite = (url: string, init: RequestInit) => fetch(url, init);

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

/**
 * Checks if a WAM file exists in map-storage
 * Uses GET /maps endpoint to query the maps cache
 *
 * NOTE: The cache can be stale or regenerating after a deploy
 * (WAMVersionHash changes when types.ts changes). A cache miss
 * should not be treated as definitive — use safeWamExists() instead
 * which adds a direct HEAD check as secondary guard.
 */
export async function checkWamExists(
  publicMapStorageUrl: string,
  wamPath: string,
  apiToken: string
): Promise<boolean> {
  try {
    const baseUrl = publicMapStorageUrl.replace(/\/$/, '');
    const response = await storageFetch(`${baseUrl}/maps`, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      console.warn(`Failed to check WAM existence: ${response.status} ${response.statusText}`);
      return false;
    }

    const data = await response.json() as MapsCacheFileFormat;
    return data.maps?.[wamPath] !== undefined;
  } catch (error) {
    console.error('Error checking WAM existence:', error);
    return false;
  }
}

/**
 * Directly checks if a WAM file exists by HEAD request to the actual WAM URL.
 * Unlike checkWamExists (which queries the cache), this reaches the actual
 * file in map-storage, bypassing any cache staleness or version hash issues.
 */
export async function checkWamExistsDirect(
  publicMapStorageUrl: string,
  wamPath: string,
  apiToken: string
): Promise<boolean> {
  try {
    const baseUrl = publicMapStorageUrl.replace(/\/$/, '');
    const response = await storageFetch(`${baseUrl}/${wamPath}`, {
      method: 'HEAD',
      headers: {
        'Authorization': `Bearer ${apiToken}`,
      },
    });
    return response.ok;
  } catch (error) {
    console.error('Error directly checking WAM file existence:', error);
    return false;
  }
}

/**
 * Combined WAM existence check using a dual-check guard.
 *
 * First checks the cache, then if the cache misses, verifies via a direct
 * HEAD request to the actual WAM URL. Only returns false (doesn't exist)
 * if BOTH checks agree.
 *
 * This prevents a false cache miss (e.g. after deploy when the cache was
 * regenerated but the WAM file still exists on S3) from triggering a
 * destructive overwrite via createWamFile().
 */
export async function safeWamExists(
  publicMapStorageUrl: string,
  wamPath: string,
  apiToken: string
): Promise<boolean> {
  // First check: fast path via cache
  const cacheExists = await checkWamExists(publicMapStorageUrl, wamPath, apiToken);
  if (cacheExists) {
    return true;
  }

  // Cache miss — verify via direct HEAD to rule out stale cache
  return await checkWamExistsDirect(publicMapStorageUrl, wamPath, apiToken);
}

/**
 * Creates a WAM file in map-storage via PUT method
 * The WAM file references an external TMJ URL
 */
export async function createWamFile(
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

  try {
    const baseUrl = publicMapStorageUrl.replace(/\/$/, '');
    const response = await storageWrite(`${baseUrl}/${wamPath}`, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(wamFile),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create WAM file: ${response.status} ${response.statusText} - ${errorText}`);
    }

    console.log(`Created WAM file at ${wamPath}`);
  } catch (error) {
    console.error('Error creating WAM file:', error);
    throw new Error(`Failed to create WAM file: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Does the WAM file exist? Three answers, because "I could not find out" is not "it is not there".
 * Only "missing" (the storage itself said 404 to a direct request) may lead to writing a new file.
 */
export type WamState = 'present' | 'missing' | 'unknown';

export async function checkWamState(
  publicMapStorageUrl: string,
  wamPath: string,
  apiToken: string
): Promise<WamState> {
  if (await checkWamExists(publicMapStorageUrl, wamPath, apiToken)) {
    return 'present';
  }
  try {
    const baseUrl = publicMapStorageUrl.replace(/\/$/, '');
    const response = await storageFetch(`${baseUrl}/${wamPath}`, {
      method: 'HEAD',
      headers: { 'Authorization': `Bearer ${apiToken}` },
    });
    if (response.ok) return 'present';
    return response.status === 404 ? 'missing' : 'unknown';
  } catch (error) {
    console.error('Error directly checking WAM file existence:', error);
    return 'unknown';
  }
}

/**
 * Points an existing WAM file at another map and touches nothing else in it.
 *
 * Map-storage applies the patch to the file as it is at that moment, one write at a time, so anything placed in the
 * map editor (chairs, portals, areas) is kept, including what was placed a moment ago. A whole-file overwrite would
 * lose it. Never replace this with read-modify-write: the window between the read and the write loses edits.
 */
export async function patchWamMapUrl(
  publicMapStorageUrl: string,
  wamPath: string,
  externalMapUrl: string,
  apiToken: string
): Promise<void> {
  const baseUrl = publicMapStorageUrl.replace(/\/$/, '');
  const response = await storageFetch(`${baseUrl}/${wamPath}`, {
    method: 'PATCH',
    headers: {
      'Authorization': `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify([{ op: 'replace', path: '/mapUrl', value: externalMapUrl }]),
  });
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to patch WAM file: ${response.status} ${response.statusText} - ${errorText}`);
  }
}

/**
 * Copies the editable layer of a room to a new path (a renamed room), pointing the copy at `externalMapUrl`.
 * The original is left exactly as it was. Only call this when the new path is known to be missing.
 */
export async function copyWamFile(
  publicMapStorageUrl: string,
  fromWamPath: string,
  toWamPath: string,
  externalMapUrl: string,
  apiToken: string
): Promise<void> {
  const baseUrl = publicMapStorageUrl.replace(/\/$/, '');
  const read = await storageFetch(`${baseUrl}/${fromWamPath}`, {
    method: 'GET',
    headers: { 'Authorization': `Bearer ${apiToken}` },
  });
  if (!read.ok) {
    throw new Error(`Failed to read WAM file to copy: ${read.status} ${read.statusText}`);
  }
  const wam = (await read.json()) as WAMFileFormat;
  const write = await storageWrite(`${baseUrl}/${toWamPath}`, {
    method: 'PUT',
    headers: {
      'Authorization': `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ...wam, mapUrl: externalMapUrl }),
  });
  if (!write.ok) {
    const errorText = await write.text();
    throw new Error(`Failed to copy WAM file: ${write.status} ${write.statusText} - ${errorText}`);
  }
}


/**
 * Runs `work` while holding a database lock for one room's WAM path, so two saves of the same room can never both be
 * creating (or copying into) the file at once. Map-storage has no create-only write, so this is what keeps a file that
 * one save just created from being replaced by another save's delayed write. Callers look again for the file once they
 * hold the lock. Every place in Orbit that creates a WAM file takes this lock; the map editor never creates one, it
 * only edits files that exist.
 */
/**
 * How long the lock's transaction may last: longer than the HTTP client's own header and body limits (5 minutes each),
 * so the lock is never released while a PUT is still in flight.
 */
export const WAM_CREATE_LOCK_HOLD_MS = 12 * 60_000;

/** How long a request waits for a busy room's create lock before giving up. */
export const WAM_CREATE_LOCK_WAIT_MS = 10_000;

export async function withWamCreateLock<T>(
  wamPath: string,
  work: () => Promise<T>,
  options: { waitMs?: number } = {}
): Promise<T> {
  const waitMs = Math.max(1, Math.floor(options.waitMs ?? WAM_CREATE_LOCK_WAIT_MS));
  const { prisma } = await import('@/lib/db'); // loaded when needed, so scripts that only read WAM paths need no database
  return prisma.$transaction(
    async (tx) => {
      // A request that waits for a busy room gives up after `waitMs` (Postgres cancels the wait itself), so
      // many first visits to one new room can never hold database connections for ever.
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${waitMs}ms'`);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`wam-create:${wamPath}`}, 0))`;
      await tx.$executeRawUnsafe('SET LOCAL lock_timeout = 0');
      return work();
    },
    { maxWait: 10_000, timeout: WAM_CREATE_LOCK_HOLD_MS }
  );
}

/**
 * Creates a room's WAM file only if it is missing, under the per-room lock, looking again once the lock is held.
 * 'present': it already existed (or another request just created it) and was left exactly as it is.
 * 'skipped': storage could not say whether it exists, so nothing was written.
 */
export async function ensureWamFile(args: {
  publicMapStorageUrl: string;
  apiToken: string;
  playUrl: string;
  wamPath: string;
  mapUrl: string;
}): Promise<'created' | 'present' | 'skipped'> {
  const { publicMapStorageUrl, apiToken, playUrl, wamPath, mapUrl } = args;
  return withWamCreateLock(wamPath, async () => {
    const state = await checkWamState(publicMapStorageUrl, wamPath, apiToken);
    if (state === 'unknown') return 'skipped';
    if (state === 'present') return 'present';
    await createWamFile(publicMapStorageUrl, wamPath, mapUrl, apiToken, playUrl);
    return 'created';
  });
}

export type WamSyncResult =
  | 'unchanged' // the file already points at this map: nothing was written
  | 'map-swapped' // same file, new map link, placed items kept
  | 'created' // there was no file: a fresh one was written
  | 'copied' // the room moved to a new path: its items were copied there
  | 'skipped'; // storage could not say what exists: nothing was written

/** The map link inside a stored WAM file, or undefined when storage could not give the file. */
async function readWamMapUrl(
  publicMapStorageUrl: string,
  wamPath: string,
  apiToken: string
): Promise<string | undefined> {
  try {
    const baseUrl = publicMapStorageUrl.replace(/\/$/, '');
    const response = await storageFetch(`${baseUrl}/${wamPath}`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${apiToken}` },
    });
    if (!response.ok) return undefined;
    const wam = (await response.json()) as { mapUrl?: unknown };
    return typeof wam.mapUrl === 'string' ? wam.mapUrl : undefined;
  } catch (error) {
    console.error('Error reading WAM file map link:', error);
    return undefined;
  }
}

/**
 * Brings a room's WAM file in line with a saved room, without ever replacing what people placed in the editor.
 *
 * - The file exists and already points at the room's map: nothing is written. The file itself is asked, never the
 *   database: a save that committed a new map but failed to reach storage is retried by the next save (CodeRabbit,
 *   Orbit #1116).
 * - The file exists and points elsewhere: only the map link is swapped (atomic patch).
 * - The file is missing and the room was renamed: the old file's contents are copied to the new path.
 * - The file is missing otherwise: a fresh one is written.
 * - Storage could not say whether the file exists: nothing is written.
 *
 * Map-storage has no create-only write, so creating or copying a file happens under a per-room database lock, after
 * looking for the file again: a file another save created in the meantime is kept (CodeRabbit, Orbit #1116).
 */
export async function syncRoomWam(args: {
  publicMapStorageUrl: string;
  apiToken: string;
  playUrl: string;
  wamPath: string;
  /** Where the room's file was before this save, when the room's place changed. */
  previousWamPath?: string;
  mapUrl: string;
}): Promise<WamSyncResult> {
  const { publicMapStorageUrl, apiToken, playUrl, wamPath, previousWamPath, mapUrl } = args;

  const alignExisting = async (): Promise<WamSyncResult> => {
    const current = await readWamMapUrl(publicMapStorageUrl, wamPath, apiToken);
    if (current === undefined) return 'skipped';
    if (current === mapUrl) return 'unchanged';
    await patchWamMapUrl(publicMapStorageUrl, wamPath, mapUrl, apiToken);
    return 'map-swapped';
  };

  const state = await checkWamState(publicMapStorageUrl, wamPath, apiToken);
  if (state === 'unknown') return 'skipped';
  if (state === 'present') return alignExisting();

  let copyFrom: string | undefined;
  if (previousWamPath && previousWamPath !== wamPath) {
    const previous = await checkWamState(publicMapStorageUrl, previousWamPath, apiToken);
    if (previous === 'unknown') return 'skipped';
    if (previous === 'present') copyFrom = previousWamPath;
  }

  return withWamCreateLock(wamPath, async () => {
    // Look again now that nobody else can be creating it: a file that appeared meanwhile is kept.
    const justBefore = await checkWamState(publicMapStorageUrl, wamPath, apiToken);
    if (justBefore === 'unknown') return 'skipped';
    if (justBefore === 'present') return alignExisting();

    if (copyFrom) {
      await copyWamFile(publicMapStorageUrl, copyFrom, wamPath, mapUrl, apiToken);
      return 'copied';
    }
    await createWamFile(publicMapStorageUrl, wamPath, mapUrl, apiToken, playUrl);
    return 'created';
  });
}

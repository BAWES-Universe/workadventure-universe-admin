/**
 * Map Storage Integration
 * 
 * Functions for interacting with map-storage service to manage WAM files.
 * WAM files are created via PUT method and reference external TMJ URLs.
 */

/**
 * Reads and patches give up after this long (they are harmless to abandon).
 *
 * Whole-file writes (PUT) are different. Every creating PUT sends "If-None-Match: *" (create only: map-storage answers
 * 412 and writes nothing when the file is already there), so a late write can never replace a furnished file on a
 * map-storage that honours it. An older map-storage ignores the header, so a PUT is still never abandoned by the
 * client: the create lock is held until the PUT has finished or failed at the connection, and the lock's transaction
 * lasts longer than the HTTP client's own limits. Otherwise the lock could be released while a delayed PUT is still on
 * its way to overwrite a file another request created and people furnished (CodeRabbit and the Opus read on Orbit
 * #1116).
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
): Promise<'created' | 'exists'> {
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
        // Create only: if the file is already there, map-storage answers 412 and writes nothing.
        'If-None-Match': '*',
      },
      body: JSON.stringify(wamFile),
    });

    if (response.status === 412) {
      console.log(`WAM file at ${wamPath} already existed; left as it is`);
      return 'exists';
    }

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create WAM file: ${response.status} ${response.statusText} - ${errorText}`);
    }

    console.log(`Created WAM file at ${wamPath}`);
    return 'created';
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
): Promise<'copied' | 'exists'> {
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
      // Create only: a file that appeared at the new address meanwhile is never replaced.
      'If-None-Match': '*',
    },
    body: JSON.stringify({ ...wam, mapUrl: externalMapUrl }),
  });
  if (write.status === 412) return 'exists';
  if (!write.ok) {
    const errorText = await write.text();
    throw new Error(`Failed to copy WAM file: ${write.status} ${write.statusText} - ${errorText}`);
  }
  return 'copied';
}


/**
 * Runs `work` while holding a database lock for one room's WAM path, so two saves of the same room can never both be
 * creating (or copying into) the file at once. An older map-storage ignores the create-only header, so this is what keeps a file that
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
    const written = await createWamFile(publicMapStorageUrl, wamPath, mapUrl, apiToken, playUrl);
    return written === 'exists' ? 'present' : 'created';
  });
}

type StoredWam = { mapUrl?: string; entities?: Record<string, unknown>; areas?: unknown[]; entityCollections?: unknown[] };

async function readWam(publicMapStorageUrl: string, wamPath: string, apiToken: string): Promise<StoredWam | undefined> {
  try {
    const baseUrl = publicMapStorageUrl.replace(/\/$/, '');
    const response = await storageFetch(`${baseUrl}/${wamPath}`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${apiToken}` },
    });
    return response.ok ? ((await response.json()) as StoredWam) : undefined;
  } catch (error) {
    console.error('Error reading WAM file:', error);
    return undefined;
  }
}

/** Nothing placed yet: what a fresh overlay looks like. */
const isPristine = (wam: StoredWam) => Object.keys(wam.entities ?? {}).length === 0 && (wam.areas ?? []).length === 0;

export type RenameCarryResult =
  | 'copied' // the new address had nothing: the old overlay was copied there
  | 'filled' // the new address had an empty overlay: the old items were put into it, atomically
  | 'kept' // the new address already has placed items of its own: left exactly as they are
  | 'nothing-to-move' // the old address has no overlay, or nothing was placed in it
  | 'skipped'; // storage could not say: nothing was written, and the rename must not go ahead

/**
 * Moves a room's placed items to its new address BEFORE the new name is saved, so that nobody can visit the new address
 * and get an empty overlay in between (GPT review of Orbit #1116). The old overlay is never edited or deleted.
 *
 * - New address has no file: the old file is copied there.
 * - New address has an empty file (a visit or an earlier rename left it): the old items are put into it with one atomic
 *   patch that first checks it is still empty, so an editor's items placed a moment ago are never overwritten.
 * - New address has placed items: they are the newer truth and are left alone.
 * Runs under the same per-room create lock as every other creator, for the new address.
 */
export async function carryOverlayToNewPath(args: {
  publicMapStorageUrl: string;
  apiToken: string;
  fromWamPath: string;
  toWamPath: string;
  mapUrl: string;
}): Promise<RenameCarryResult> {
  const { publicMapStorageUrl, apiToken, fromWamPath, toWamPath, mapUrl } = args;
  if (fromWamPath === toWamPath) return 'nothing-to-move';

  const fromState = await checkWamState(publicMapStorageUrl, fromWamPath, apiToken);
  if (fromState === 'unknown') return 'skipped';
  if (fromState === 'missing') return 'nothing-to-move';

  return withWamCreateLock(toWamPath, async () => {
    const source = await readWam(publicMapStorageUrl, fromWamPath, apiToken);
    if (!source) return 'skipped';
    if (isPristine(source)) return 'nothing-to-move';

    const toState = await checkWamState(publicMapStorageUrl, toWamPath, apiToken);
    if (toState === 'unknown') return 'skipped';
    if (toState === 'missing') {
      const copied = await copyWamFile(publicMapStorageUrl, fromWamPath, toWamPath, mapUrl, apiToken);
      if (copied === 'copied') return 'copied';
      // Map-storage refused (412): a file appeared at the new address meanwhile. Treat it like any existing file.
    }

    const destination = await readWam(publicMapStorageUrl, toWamPath, apiToken);
    if (!destination) return 'skipped';
    if (!isPristine(destination)) return 'kept';

    const baseUrl = publicMapStorageUrl.replace(/\/$/, '');
    const response = await storageFetch(`${baseUrl}/${toWamPath}`, {
      method: 'PATCH',
      headers: { 'Authorization': `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([
        // Only if it is still empty when the patch is applied; otherwise none of it is applied.
        { op: 'test', path: '/entities', value: {} },
        { op: 'test', path: '/areas', value: [] },
        { op: 'replace', path: '/entities', value: source.entities ?? {} },
        { op: 'replace', path: '/areas', value: source.areas ?? [] },
        { op: 'replace', path: '/entityCollections', value: source.entityCollections ?? [] },
        { op: 'replace', path: '/mapUrl', value: mapUrl },
      ]),
    });
    if (response.ok) return 'filled';
    // The check inside the patch failed if someone placed an item meanwhile: theirs stays.
    const again = await readWam(publicMapStorageUrl, toWamPath, apiToken);
    if (again && !isPristine(again)) return 'kept';
    throw new Error(`Failed to fill WAM file: ${response.status} ${response.statusText}`);
  });
}

export type WamSyncResult =
  | 'unchanged' // the file already points at this map: nothing was written
  | 'map-swapped' // same file, new map link, placed items kept
  | 'created' // there was no file: a fresh one was written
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
 * - The file is missing otherwise: a fresh one is written.
 * - Storage could not say whether the file exists: nothing is written.
 *
 * Creating or copying a file is create-only (If-None-Match: *) and happens under a per-room database lock, after
 * looking for the file again: a file another save created in the meantime is kept (CodeRabbit, Orbit #1116).
 */
export async function syncRoomWam(args: {
  publicMapStorageUrl: string;
  apiToken: string;
  playUrl: string;
  wamPath: string;
  mapUrl: string;
}): Promise<WamSyncResult> {
  const { publicMapStorageUrl, apiToken, playUrl, wamPath, mapUrl } = args;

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

  return withWamCreateLock(wamPath, async () => {
    // Look again now that nobody else can be creating it: a file that appeared meanwhile is kept.
    const justBefore = await checkWamState(publicMapStorageUrl, wamPath, apiToken);
    if (justBefore === 'unknown') return 'skipped';
    if (justBefore === 'present') return alignExisting();

    const written = await createWamFile(publicMapStorageUrl, wamPath, mapUrl, apiToken, playUrl);
    if (written === 'exists') return alignExisting();
    return 'created';
  });
}

import { createHash } from 'node:crypto';

/**
 * Map Storage Integration
 * 
 * Functions for interacting with map-storage service to manage WAM files.
 * WAM files are created via PUT method and reference external TMJ URLs.
 */

/**
 * Reads and patches give up after this long, a whole-file write (PUT) after `MAP_STORAGE_WRITE_TIMEOUT_MS`.
 *
 * Every creating PUT sends "If-None-Match: *" (create only): a map-storage that has the paired change (game #2260)
 * answers 412 and writes nothing when the file is already there, so a write that arrives late can never replace a
 * furnished file. An older map-storage ignores the header; there, a PUT dropped by the client could still land late.
 * That is the accepted window until #2260 is deployed. It is kept small by the limits here and by the per-room lock.
 */
export const MAP_STORAGE_REQUEST_TIMEOUT_MS = 8_000;
export const MAP_STORAGE_WRITE_TIMEOUT_MS = 30_000;
const storageFetch = (url: string, init: RequestInit) =>
  fetch(url, { ...init, signal: AbortSignal.timeout(MAP_STORAGE_REQUEST_TIMEOUT_MS) });
/** A whole-file write: a longer limit than a read, since the file is written to disk or S3 before storage answers. */
const storageWrite = (url: string, init: RequestInit) =>
  fetch(url, { ...init, signal: AbortSignal.timeout(MAP_STORAGE_WRITE_TIMEOUT_MS) });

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

/** The domain that room addresses in map-storage start with: DEFAULT_DOMAIN, else the host of PLAY_URL. */
export function getWamDomain(playUrl: string): string {
  if (process.env.DEFAULT_DOMAIN) return process.env.DEFAULT_DOMAIN;
  try {
    return new URL(playUrl).hostname;
  } catch {
    return 'workadventure.localhost';
  }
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

/** The same placed items and areas, whatever order the keys came back in. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : v
  );
const sameLayer = (a: StoredWam, b: StoredWam) =>
  canonical([a.entities ?? {}, a.areas ?? []]) === canonical([b.entities ?? {}, b.areas ?? []]);
/** A fingerprint of the placed items and areas: it changes as soon as anybody edits them. */
const layerHash = (wam: StoredWam) =>
  createHash('sha256').update(canonical([wam.entities ?? {}, wam.areas ?? []])).digest('hex');

type RenameTag = { from: string; layer: string; roomId: string };
/** Adds the rename tag to a file's `vendor` field (free-form data nobody else reads), keeping what was there. */
const withRenameTag = (vendor: unknown, tag: RenameTag) => ({
  ...(vendor && typeof vendor === 'object' && !Array.isArray(vendor) ? (vendor as Record<string, unknown>) : {}),
  universeRenameCopy: tag,
});
/** The `vendor` field without the rename tag. */
const withoutRenameTag = (vendor: unknown): Record<string, unknown> => {
  const rest = { ...((vendor ?? {}) as Record<string, unknown>) };
  delete rest.universeRenameCopy;
  return rest;
};
const renameTagOf = (wam: StoredWam): RenameTag | undefined => {
  const tag = (wam.vendor as { universeRenameCopy?: Partial<RenameTag> } | undefined)?.universeRenameCopy;
  return tag && typeof tag.from === 'string' && typeof tag.layer === 'string' && typeof tag.roomId === 'string'
    ? (tag as RenameTag)
    : undefined;
};

/**
 * Copies the editable layer of a room to a new path (a renamed room), pointing the copy at `externalMapUrl`.
 * The original is left exactly as it was. Only call this when the new path is known to be missing.
 */
export async function copyWamFile(
  publicMapStorageUrl: string,
  fromWamPath: string,
  toWamPath: string,
  externalMapUrl: string,
  apiToken: string,
  roomId: string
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
    // The copy is tagged with where it came from, a fingerprint of what was copied and the room that made it, so a
    // retry of the same rename can tell "my own copy, nobody has edited it" from "someone else's items", also when an
    // earlier room's copy was left behind by a deleted room (Opus N1, CodeRabbit on Orbit #1116).
    body: JSON.stringify({
      ...wam,
      mapUrl: externalMapUrl,
      vendor: withRenameTag((wam as StoredWam).vendor, { from: fromWamPath, layer: layerHash(wam as StoredWam), roomId }),
    }),
  });
  if (write.status === 412) return 'exists';
  if (!write.ok) {
    const errorText = await write.text();
    throw new Error(`Failed to copy WAM file: ${write.status} ${write.statusText} - ${errorText}`);
  }
  return 'copied';
}


/**
 * Runs `work` while holding a database lock for one room's WAM path, so two requests can never both be creating (or
 * copying into) the file at once. Callers look again for the file once they hold the lock. Every place in Orbit that
 * creates a WAM file takes this lock; the map editor never creates one, it only edits files that exist.
 *
 * A busy room is answered at once, never waited for inside a transaction: waiting would hold one of Orbit's few
 * database connections per waiter, and a burst of waiters starved the whole process (Opus read of Orbit #1116). The
 * lock is tried a few times with a short pause between tries, outside any transaction, then `WAM_ROOM_BUSY` is
 * returned and the caller uses its existing fallback (plain map link, no write, or a refused rename).
 */
export const WAM_ROOM_BUSY = 'busy' as const;

/** How long the lock's transaction may last: longer than the slowest legitimate chain of storage calls inside it. */
export const WAM_CREATE_LOCK_HOLD_MS = 2 * 60_000;

const WAM_LOCK_ATTEMPTS = 4;
const WAM_LOCK_PAUSE_MS = 250;

/**
 * Most lock holders at once in one process. A holder keeps one database connection while it talks to storage, and
 * Orbit's pool is small (10), so first visits to ten different rooms with a slow storage could otherwise take every
 * connection and make unrelated queries wait (CodeRabbit on Orbit #1116). Past this many, a request is told "busy" at
 * once, without touching the database, exactly like a busy room.
 *
 * Pool arithmetic: a holder keeps ONE connection for its lock transaction and, while it holds the lock, a room save also
 * asks the database for the room's current map link through the shared client, which takes a second connection for a
 * moment. So at most 2 connections per holder: 3 holders use at most 6 of the 10, and 4 are always left for everything else.
 */
export const WAM_LOCK_MAX_HOLDERS = 3;
let wamLockHolders = 0;

export async function withWamCreateLock<T>(
  wamPath: string,
  work: () => Promise<T>,
  options: { attempts?: number; pauseMs?: number } = {}
): Promise<T | typeof WAM_ROOM_BUSY> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? WAM_LOCK_ATTEMPTS));
  const pauseMs = Math.max(0, options.pauseMs ?? WAM_LOCK_PAUSE_MS);
  const { prisma } = await import('@/lib/db'); // loaded when needed, so scripts that only read WAM paths need no database
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let result: T | typeof WAM_ROOM_BUSY = WAM_ROOM_BUSY;
    if (wamLockHolders < WAM_LOCK_MAX_HOLDERS) {
      wamLockHolders++;
      try {
        result = await prisma.$transaction(
          async (tx) => {
            const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`
              SELECT pg_try_advisory_xact_lock(hashtextextended(${`wam-create:${wamPath}`}, 0)) AS locked`;
            if (!rows[0]?.locked) return WAM_ROOM_BUSY;
            return work();
          },
          { maxWait: 2_000, timeout: WAM_CREATE_LOCK_HOLD_MS }
        );
      } finally {
        wamLockHolders--;
      }
    }
    if (result !== WAM_ROOM_BUSY) return result as T;
    if (attempt < attempts) await new Promise<void>((resolve) => setTimeout(resolve, pauseMs));
  }
  return WAM_ROOM_BUSY;
}

/**
 * Creates a room's WAM file only if it is missing, under the per-room lock, looking again once the lock is held.
 * 'present': it already existed (or another request just created it) and was left exactly as it is.
 * 'skipped': storage could not say whether it exists, or another request is busy creating it: nothing was written.
 */
export async function ensureWamFile(args: {
  publicMapStorageUrl: string;
  apiToken: string;
  playUrl: string;
  wamPath: string;
  mapUrl: string;
}): Promise<'created' | 'present' | 'skipped'> {
  const { publicMapStorageUrl, apiToken, playUrl, wamPath, mapUrl } = args;
  const result = await withWamCreateLock<'created' | 'present' | 'skipped'>(wamPath, async () => {
    const state = await checkWamState(publicMapStorageUrl, wamPath, apiToken);
    if (state === 'unknown') return 'skipped';
    if (state === 'present') return 'present';
    const written = await createWamFile(publicMapStorageUrl, wamPath, mapUrl, apiToken, playUrl);
    return written === 'exists' ? 'present' : 'created';
  });
  return result === WAM_ROOM_BUSY ? 'skipped' : result;
}

type StoredWam = {
  mapUrl?: string;
  entities?: Record<string, unknown>;
  areas?: unknown[];
  entityCollections?: unknown[];
  vendor?: unknown;
};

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
  | 'filled' // the new address had an empty overlay, or this room's own untouched copy: the old items were put into it, atomically
  | 'kept' // the new address already has the same placed items (an earlier try of this same rename): left as they are
  | 'conflict' // the new address has DIFFERENT placed items (an earlier room's, or newer edits): nothing was changed
  | 'nothing-to-move' // the old address has no overlay, or nothing was placed in it
  | 'skipped'; // storage could not say: nothing was written, and the rename must not go ahead

/** What a rename came to. `committed` is the saved room once the new name was saved; `commitFailed` if saving it threw. */
export type RenameOutcome<T> = {
  result: RenameCarryResult | 'taken'; // 'taken': another room got the new name first. Only 'conflict', 'skipped' and 'taken' save nothing.
  committed?: T;
  commitFailed?: { error: unknown };
};

/**
 * Moves a room's placed items to its new address BEFORE the new name is saved, so that nobody can visit the new address
 * and get an empty overlay in between (GPT review of Orbit #1116). The old overlay is never edited or deleted.
 *
 * - New address has no file: the old file is copied there.
 * - New address has an empty file (a visit or an earlier rename left it): the old items are put into it with one atomic
 *   patch that first checks it is still empty, so an editor's items placed a moment ago are never overwritten.
 * - New address has the same placed items (an earlier try of this rename): nothing to do.
 * - New address has different placed items (renaming back to an earlier name, or onto an earlier room's name): the
 *   rename is refused ('conflict'), because silently keeping either side would hide the other's edits.
 *
 * The new address is reserved for the whole rename: everything runs under that address's create lock, which is held
 * until `commit` (saving the new name) has finished. Once the lock is held, `isDestinationFree` is asked again, so a
 * room that lost a race for the same name ('taken') never writes its furniture to the winner's address (CodeRabbit).
 * A room whose lock is busy, or storage that cannot answer, gives 'skipped'.
 */
export async function carryOverlayToNewPath<T>(args: {
  publicMapStorageUrl: string;
  apiToken: string;
  /** The room being renamed: a retry by this same room may refresh its own untouched copy, no other room may. */
  roomId: string;
  fromWamPath: string;
  toWamPath: string;
  mapUrl: string;
  /** Asked once the new address is reserved: is the new name still free? */
  isDestinationFree?: () => Promise<boolean>;
  /** Saves the new name. Runs while the new address is still reserved, after the items have been carried. */
  commit: () => Promise<T>;
}): Promise<RenameOutcome<T>> {
  const { publicMapStorageUrl, apiToken, roomId, fromWamPath, toWamPath, mapUrl, isDestinationFree, commit } = args;

  // The copy's tag means "made by a rename that has not been saved yet". Once the new name is saved the tag is taken
  // off again (best effort, one atomic patch that only changes `vendor`), so what stays behind after a rename that
  // FAILED to save is recognisable: a new room is never created on top of it (CodeRabbit on Orbit #1116).
  const clearTag = async () => {
    try {
      const destination = await readWam(publicMapStorageUrl, toWamPath, apiToken);
      const tag = destination ? renameTagOf(destination) : undefined;
      if (!destination || !tag || tag.roomId !== roomId || tag.from !== fromWamPath) return;
      const rest = withoutRenameTag(destination.vendor);
      const baseUrl = publicMapStorageUrl.replace(/\/$/, '');
      const response = await storageFetch(`${baseUrl}/${toWamPath}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify([
          { op: 'test', path: '/vendor', value: destination.vendor },
          { op: 'replace', path: '/vendor', value: rest },
        ]),
      });
      if (!response.ok) console.warn(`Could not take the rename tag off ${toWamPath}: ${response.status}`);
    } catch (error) {
      console.warn('Could not take the rename tag off the new address:', error);
    }
  };

  const finish = async (result: Exclude<RenameCarryResult, 'conflict' | 'skipped'>): Promise<RenameOutcome<T>> => {
    let committed: T;
    try {
      committed = await commit();
    } catch (error) {
      return { result, commitFailed: { error } };
    }
    if (result === 'copied' || result === 'filled' || result === 'kept') await clearTag();
    return { result, committed };
  };

  const carried = await withWamCreateLock<RenameOutcome<T>>(toWamPath, async () => {
    if (isDestinationFree && !(await isDestinationFree())) return { result: 'taken' };
    if (fromWamPath === toWamPath) return finish('nothing-to-move');

    const fromState = await checkWamState(publicMapStorageUrl, fromWamPath, apiToken);
    if (fromState === 'unknown') return { result: 'skipped' };
    if (fromState === 'missing') {
      // The old room never had an overlay, so nothing is moved. The new address is still looked at: furniture left there
      // by an earlier room must not be taken over silently (Opus L1 on the re-read), so a furnished address is refused.
      const toState = await checkWamState(publicMapStorageUrl, toWamPath, apiToken);
      if (toState === 'unknown') return { result: 'skipped' };
      if (toState === 'missing') return finish('nothing-to-move');
      const destination = await readWam(publicMapStorageUrl, toWamPath, apiToken);
      if (!destination) return { result: 'skipped' };
      return isPristine(destination) ? finish('nothing-to-move') : { result: 'conflict' };
    }

    let source = await readWam(publicMapStorageUrl, fromWamPath, apiToken);
    if (!source) return { result: 'skipped' };

    const toState = await checkWamState(publicMapStorageUrl, toWamPath, apiToken);
    if (toState === 'unknown') return { result: 'skipped' };
    if (toState === 'missing') {
      // Nothing placed in the old room and nothing at the new address: no empty file is made there.
      if (isPristine(source)) return finish('nothing-to-move');
      const copied = await copyWamFile(publicMapStorageUrl, fromWamPath, toWamPath, mapUrl, apiToken, roomId);
      if (copied === 'copied') return finish('copied');
      // Map-storage refused (412): a file appeared at the new address meanwhile. Treat it like any existing file, with
      // the old room read again: an editor may have changed it since the first read (CodeRabbit on Orbit #1116).
      source = await readWam(publicMapStorageUrl, fromWamPath, apiToken);
      if (!source) return { result: 'skipped' };
    }

    const destination = await readWam(publicMapStorageUrl, toWamPath, apiToken);
    if (!destination) return { result: 'skipped' };
    // An empty old room and an empty new address: nothing to do.
    if (isPristine(source) && isPristine(destination)) return finish('nothing-to-move');

    // What may be written into the destination, and when:
    // - it is empty: fill it;
    // - it is an unfinished copy of a rename (it still has the rename tag) that nobody has edited since (its
    //   fingerprint still matches): refresh it with the old room's current items, which may be none at all (an editor
    //   removed the last item since). The tag is taken off once a rename is saved, so a copy that still has it was never
    //   saved, whichever room made it: it duplicates a file that a rename never edits or deletes, so nothing is lost,
    //   and a name is never blocked for good by it (Opus N1, GPT, Opus on c3b0a08e);
    // - it is the same items already: nothing to do;
    // - anything else is somebody's own items: refuse.
    const tag = renameTagOf(destination);
    const untouchedCopy = tag !== undefined && tag.layer === layerHash(destination);
    if (!isPristine(destination)) {
      if (sameLayer(source, destination)) return finish('kept');
      if (!untouchedCopy) return { result: 'conflict' };
    }

    const baseUrl = publicMapStorageUrl.replace(/\/$/, '');
    const response = await storageFetch(`${baseUrl}/${toWamPath}`, {
      method: 'PATCH',
      headers: { 'Authorization': `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([
        // Only if the destination still holds exactly what was just read (empty, or the untouched copy); otherwise
        // none of it is applied and whatever somebody placed meanwhile stays.
        { op: 'test', path: '/entities', value: destination.entities ?? {} },
        { op: 'test', path: '/areas', value: destination.areas ?? [] },
        { op: 'replace', path: '/entities', value: source.entities ?? {} },
        { op: 'replace', path: '/areas', value: source.areas ?? [] },
        { op: 'replace', path: '/entityCollections', value: source.entityCollections ?? [] },
        { op: 'replace', path: '/mapUrl', value: mapUrl },
        { op: 'add', path: '/vendor', value: withRenameTag(destination.vendor, { from: fromWamPath, layer: layerHash(source), roomId }) },
      ]),
    });
    if (response.ok) return finish('filled');
    // The check inside the patch failed if someone placed an item meanwhile: theirs stays.
    const again = await readWam(publicMapStorageUrl, toWamPath, apiToken);
    if (again && !isPristine(again)) return sameLayer(source, again) ? finish('kept') : { result: 'conflict' };
    throw new Error(`Failed to fill WAM file: ${response.status} ${response.statusText}`);
  });
  return carried === WAM_ROOM_BUSY ? { result: 'skipped' } : carried;
}

/**
 * A new room is about to be created at this address. If a rename once left an unfinished copy here (it still has the
 * rename tag and nobody has edited it since), the copy holds another room's furniture: the new room would show it. The
 * copy is made empty and pointed at the new room's map, in one atomic patch that first checks it is still exactly what
 * was read. Nothing is lost: the copy was made from a file that a rename never edits or deletes, and the copy itself is
 * never deleted (deleting a map file also deletes the resources its areas share). The tag goes with it, so no name is
 * ever blocked for good (Opus on Orbit #1116). A file without the tag, or whose items somebody has edited, is left as it
 * is, as before this change. Call it under the address's create lock, once the name is known to be free.
 * 'none': nothing to do; 'released': the unfinished copy was emptied; 'unknown': storage could not say, or the copy
 * changed while it was looked at: nothing was changed, try again.
 */
export async function releaseUnfinishedRenameCopy(args: {
  publicMapStorageUrl: string;
  apiToken: string;
  wamPath: string;
  mapUrl: string;
}): Promise<'none' | 'released' | 'unknown'> {
  const { publicMapStorageUrl, apiToken, wamPath, mapUrl } = args;
  const state = await checkWamState(publicMapStorageUrl, wamPath, apiToken);
  if (state === 'unknown') return 'unknown';
  if (state === 'missing') return 'none';
  const wam = await readWam(publicMapStorageUrl, wamPath, apiToken);
  if (!wam) return 'unknown';
  const tag = renameTagOf(wam);
  if (!tag || tag.layer !== layerHash(wam)) return 'none';
  const rest = withoutRenameTag(wam.vendor);
  const baseUrl = publicMapStorageUrl.replace(/\/$/, '');
  const response = await storageFetch(`${baseUrl}/${wamPath}`, {
    method: 'PATCH',
    headers: { 'Authorization': `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify([
      { op: 'test', path: '/entities', value: wam.entities ?? {} },
      { op: 'test', path: '/areas', value: wam.areas ?? [] },
      { op: 'test', path: '/vendor', value: wam.vendor },
      { op: 'replace', path: '/entities', value: {} },
      { op: 'replace', path: '/areas', value: [] },
      { op: 'replace', path: '/mapUrl', value: mapUrl },
      { op: 'replace', path: '/vendor', value: rest },
    ]),
  });
  return response.ok ? 'released' : 'unknown';
}

export type WamSyncResult =
  | 'unchanged' // the file already points at this map: nothing was written
  | 'map-swapped' // same file, new map link, placed items kept
  | 'created' // there was no file: a fresh one was written
  | 'skipped' // storage could not say what exists: nothing was written
  | 'room-left'; // the room is gone or has another address by now: nothing was written for it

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
 * Creating or copying a file is create-only (If-None-Match: *) and happens under a per-room database lock (a busy
 * room is 'skipped' at once), after looking for the file again: a file another save created in the meantime is kept (CodeRabbit, Orbit #1116).
 */
export async function syncRoomWam(args: {
  publicMapStorageUrl: string;
  apiToken: string;
  playUrl: string;
  wamPath: string;
  mapUrl: string;
  /**
   * The map link the room has RIGHT NOW, or undefined when the room is gone or no longer owns this address. When given,
   * every write is made under the per-room lock and decided against this answer, asked once the lock is held: a save that
   * was slow can never put an older map in the file, or write at an address the room has left (GPT read of Orbit #1116).
   * Looking at an already matching file still needs no lock.
   */
  currentMapUrl?: () => Promise<string | undefined>;
}): Promise<WamSyncResult> {
  const { publicMapStorageUrl, apiToken, playUrl, wamPath, mapUrl, currentMapUrl } = args;

  /** The link the file should have: asked now, under the lock, when the caller can say. */
  const wantedNow = async (): Promise<string | undefined> => (currentMapUrl ? currentMapUrl() : mapUrl);

  const alignExisting = async (wanted: string): Promise<WamSyncResult> => {
    const current = await readWamMapUrl(publicMapStorageUrl, wamPath, apiToken);
    if (current === undefined) return 'skipped';
    if (current === wanted) return 'unchanged';
    await patchWamMapUrl(publicMapStorageUrl, wamPath, wanted, apiToken);
    return 'map-swapped';
  };

  /** One pass under the lock: bring the file to `wanted`, creating it when it is missing. */
  const alignOnce = async (wanted: string): Promise<WamSyncResult> => {
    // Look at the file now that nobody else can be creating it: a file that appeared meanwhile is kept.
    const justBefore = await checkWamState(publicMapStorageUrl, wamPath, apiToken);
    if (justBefore === 'unknown') return 'skipped';
    if (justBefore === 'present') return alignExisting(wanted);
    const written = await createWamFile(publicMapStorageUrl, wamPath, wanted, apiToken, playUrl);
    if (written === 'exists') return alignExisting(wanted);
    return 'created';
  };

  /**
   * Under the lock: align, then ask the room again. A save that committed a newer map while this one was writing could not
   * take the lock (it was busy) and so left the file to this request: it is followed here, up to 3 rounds (Opus on
   * Orbit #1116). Only a round that wrote something is followed by another look.
   */
  const settle = async (): Promise<WamSyncResult> => {
    let outcome: WamSyncResult | undefined;
    let last: string | undefined;
    for (let round = 0; round < 3; round++) {
      const wanted = await wantedNow();
      if (!wanted) return 'room-left'; // the room left while the lock was held (even after a round that wrote): nothing more is done for it
      if (wanted === last) return outcome ?? 'unchanged';
      const done = await alignOnce(wanted);
      if (done === 'skipped') return outcome ?? 'skipped';
      outcome = outcome === 'created' || done === 'created' ? 'created' : outcome === 'map-swapped' || done === 'map-swapped' ? 'map-swapped' : done;
      if (done === 'unchanged') return outcome;
      last = wanted;
    }
    return outcome ?? 'unchanged';
  };

  const state = await checkWamState(publicMapStorageUrl, wamPath, apiToken);
  if (state === 'unknown') return 'skipped';
  if (state === 'present') {
    if (!currentMapUrl) return alignExisting(mapUrl);
    // A file that already matches needs no lock; one that does not is changed under the lock, against the room as it is then.
    const seen = await readWamMapUrl(publicMapStorageUrl, wamPath, apiToken);
    if (seen === undefined) return 'skipped';
    if (seen === mapUrl) return 'unchanged';
  }

  const result = await withWamCreateLock<WamSyncResult>(wamPath, settle);
  return result === WAM_ROOM_BUSY ? 'skipped' : result;
}

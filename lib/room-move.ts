import * as Sentry from '@sentry/nextjs';
import type { Prisma, PrismaClient } from '@prisma/client';
import { moveFolder, patchWamMapUrl } from './map-storage';
import type { PlaceKind } from './built-address';

/**
 * What a renamed room, world or universe has in map storage moves with it, one folder for each host name it may be
 * filed under. Each move is written down first, outside the rename's transaction. If the rename is undone, or Orbit
 * stops halfway, the record is what moves the folder back. Once the rename has committed, the record is only cleared.
 */
export type Folder = { from: string; to: string };

/** `address` is the renamed place's address, universe first. Its last part is the one that changes. */
export function renamedFolders(address: string[], next: string, domains: Iterable<string>): Folder[] {
  return [...new Set(domains)].map(domain => ({
    from: [domain, ...address].join('/'),
    to: [domain, ...address.slice(0, -1), next].join('/'),
  }));
}

/** Answers 'taken' when something else is at the new address. Throws when a move's outcome is not known. */
export async function moveSavedFolders(
  db: PrismaClient, storage: string, token: string, kind: PlaceKind, placeId: string, folders: Folder[]
): Promise<'taken' | undefined> {
  for (const { from, to } of folders) {
    const record = await db.roomFileMove.create({ data: { kind, placeId, from, to } });
    const result = await moveFolder(storage, from, to, token);
    // Nothing moved, so there is nothing to bring back. What is at the new address is not ours.
    if (result !== 'moved') await db.roomFileMove.delete({ where: { id: record.id } });
    if (result === 'taken') return 'taken';
  }
}

// Where the place ended up. A rename that is still running holds it, and this answers with an error instead of waiting.
async function addressNow(tx: Prisma.TransactionClient, kind: string, id: string) {
  const rows = await (kind === 'room'
    ? tx.$queryRaw<{ address: string }[]>`SELECT u.slug || '/' || w.slug || '/' || r.slug AS address FROM rooms r
        JOIN worlds w ON w.id = r.world_id JOIN universes u ON u.id = w.universe_id WHERE r.id = ${id} FOR SHARE OF r NOWAIT`
    : kind === 'world'
      ? tx.$queryRaw<{ address: string }[]>`SELECT u.slug || '/' || w.slug AS address FROM worlds w
          JOIN universes u ON u.id = w.universe_id WHERE w.id = ${id} FOR SHARE OF w NOWAIT`
      : tx.$queryRaw<{ address: string }[]>`SELECT slug AS address FROM universes WHERE id = ${id} FOR SHARE NOWAIT`);
  return rows[0]?.address;
}

// A map file that named its map by a full address in the old folder is pointed at where that file is now.
async function pointMapsAt(tx: Prisma.TransactionClient, storage: string, token: string, to: string) {
  const prefix = new URL(`${storage.replace(/\/$/, '')}/${to}/`).href;
  const domain = to.split('/')[0];
  const rooms = await tx.room.findMany({
    where: { mapUrl: { startsWith: prefix } },
    select: { mapUrl: true, slug: true, world: { select: { slug: true, universe: { select: { slug: true } } } } },
  });
  for (const { mapUrl, slug, world } of rooms) {
    await patchWamMapUrl(storage, `${domain}/${world.universe.slug}/${world.slug}/${slug}/map.wam`, mapUrl!, token);
  }
}

/** Stored links into a folder that moved. Run it in the rename's transaction. */
export async function retargetMapUrls(tx: Prisma.TransactionClient, storage: string, folders: Folder[]) {
  for (const { from, to } of folders) {
    const [before, after] = [from, to].map(folder => new URL(`${storage.replace(/\/$/, '')}/${folder}/`).href);
    const rooms = await tx.room.findMany({ where: { mapUrl: { startsWith: before } }, select: { id: true, mapUrl: true } });
    for (const { id, mapUrl } of rooms) {
      await tx.room.update({ where: { id }, data: { mapUrl: after + mapUrl!.slice(before.length) } });
    }
  }
}

/**
 * Clears the records of renames that went through, and moves back the folders of those that did not. Answers how
 * many records it settled. It never throws: what fails stays written down for the next call.
 */
export async function finishRoomFileMoves(db: PrismaClient): Promise<number> {
  const { PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: token } = process.env;
  if (!storage || !token) return 0;
  let settled = 0;
  try {
    // Latest first: a move made on top of another is undone before it.
    for (const move of await db.roomFileMove.findMany({ orderBy: { createdAt: 'desc' } })) {
      try {
        await db.$transaction(async tx => {
          const now = await addressNow(tx, move.kind, move.placeId);
          // Taking the record first gives it to one caller. A move that fails below puts it back.
          const { count } = await tx.roomFileMove.deleteMany({ where: { id: move.id } });
          if (!count) return;
          if (now === move.from.slice(move.from.indexOf('/') + 1)) {
            if (await moveFolder(storage, move.to, move.from, token) === 'taken') {
              throw new Error('Another file is at the old address.');
            }
          } else if (now) {
            await pointMapsAt(tx, storage, token, move.to);
          }
        }, { timeout: 90_000 });
        settled++;
      } catch (error) {
        // Its rename is still running, and settles it when it ends.
        if (/55P03|could not obtain lock/i.test(`${error} ${JSON.stringify((error as { meta?: unknown }).meta)}`)) continue;
        console.error('Could not finish moving the maps of a renamed place:', move.from, move.to, error);
        Sentry.captureException(error, { extra: { from: move.from, to: move.to } });
      }
    }
  } catch (error) {
    console.error('Could not read the unfinished map moves:', error);
  }
  return settled;
}

/** Whether a move under this universe is still unfinished. Another rename on top of it would split its files. */
export async function hasUnfinishedMove(db: PrismaClient, universe: string): Promise<boolean> {
  const pending = await db.roomFileMove.findMany({ select: { from: true, to: true } });
  return pending.some(({ from, to }) => [from, to].some(folder => folder.split('/')[1] === universe));
}

type Address = { universe: string; world: string; slug: string };

/**
 * The game keeps saved values under a room's path and its world's name. Written down in the rename's transaction, so
 * it is there exactly when the rename went through.
 */
export async function noteValueMoves(
  tx: Prisma.TransactionClient, rooms: Address[], renamed: (room: Address) => Address
) {
  const path = ({ universe, world, slug }: Address) => `/@/${universe}/${world}/${slug}`;
  const group = ({ universe, world }: Address) => `${universe}/${world}`;
  const batch = crypto.randomUUID();
  const moves = rooms.map(room => ({ batch, kind: 'room', from: path(room), to: path(renamed(room)) }));
  const groups = new Map(rooms.map(room => [group(room), group(renamed(room))]));
  for (const [from, to] of groups) if (from !== to) moves.push({ batch, kind: 'group', from, to });
  if (moves.length) await tx.roomValueMove.createMany({ data: moves });
}

/**
 * Tells the game about renamed rooms: it files their saved values under the new names, and anyone still in a room
 * under its old one is asked to reload, which takes them to the new one. What the game does not take stays written
 * down, in order, for the next call. It never throws.
 */
export async function sendValueMoves(db: PrismaClient, play: string | undefined): Promise<void> {
  const token = process.env.ADMIN_API_TOKEN;
  if (!play || !token) return;
  try {
    const origin = new URL(play).origin;
    const post = async (path: string, body: object) => {
      const response = await fetch(`${origin}${path}`, {
        method: 'POST',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { Authorization: token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`The game refused ${path} (HTTP ${response.status})`);
    };
    const rows = await db.roomValueMove.findMany({ orderBy: [{ createdAt: 'asc' }, { batch: 'asc' }] });
    // One rename at a time and in the order made: a room renamed twice must be followed both times.
    for (const batch of new Set(rows.map(row => row.batch))) {
      const of = (kind: string) =>
        rows.filter(row => row.batch === batch && row.kind === kind).map(({ from, to }) => ({ from, to }));
      const rooms = of('room');
      await post('/room/moved', { rooms, groups: of('group') });
      for (let next = 0; next < rooms.length; next += 8) {
        // A reload that cannot be asked for costs nothing that is saved.
        await Promise.allSettled(rooms.slice(next, next + 8)
          .map(({ from }) => post('/room/refresh', { roomId: new URL(from, origin).href })));
      }
      await db.roomValueMove.deleteMany({ where: { batch } });
    }
  } catch (error) {
    console.warn('The game has not yet moved the saved values of a renamed room:', error);
  }
}

const EVERY_MS = 60_000;
const SLOT = Symbol.for('universe.room-move.sweep');
const slot = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

/** A rename cut off by a restart is finished without waiting for a visit. A second call does nothing. */
export function startRoomMoveSweep(run: () => Promise<unknown>, everyMs: number = EVERY_MS): void {
  if (slot[SLOT]) return;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void run().catch(error => console.error('[Room moves] Sweep failed:', error)).finally(() => { running = false; });
  }, everyMs);
  timer.unref?.();
  slot[SLOT] = timer;
}

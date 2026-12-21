import type { Prisma, PrismaClient } from '@prisma/client';
import { checkWamExistsDirect, getWamPath, getWamUrl, safeWamExists, validWamSegment } from './map-storage';

// Preserve the old file key, never its origin. Only take the stored host segment when
// the rest of the path belongs to this room. A visitor's choice of link cannot change it.
export function roomWamAddresses(
  storage: string, primary: string, universe: string, world: string, room: string, stored?: string | null
) {
  const domains = new Set<string>();
  if (stored) {
    try {
      const [domain, u, w, r, file] = new URL(stored).pathname.split('/').slice(-5).map(decodeURIComponent);
      if (domain && validWamSegment(domain) && u === universe && w === world && r === room && file === 'map.wam') {
        domains.add(domain);
      }
    } catch {
      // Legacy rows can contain a relative or otherwise obsolete link.
    }
  }
  domains.add(primary);
  if (process.env.DEFAULT_DOMAIN) domains.add(process.env.DEFAULT_DOMAIN);
  return [...domains].map(domain => ({
    path: getWamPath(domain, universe, world, room),
    url: getWamUrl(domain, universe, world, room, storage),
  }));
}

export async function findRoomWam(storage: string, token: string, addresses: ReturnType<typeof roomWamAddresses>) {
  for (const address of addresses) {
    // An alternate is considered only after the preceding address returned a direct 404.
    if (await safeWamExists(storage, address.path, token)) return address;
  }
}

export class RoomAddressError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

// Hold the unique address while checking storage. Another room cannot claim and vacate
// this address between the check and commit. A conflict rolls back the uncommitted row.
export async function reserveRoomAddress<T extends { worldId: string }>(
  db: PrismaClient, universe: string, world: string, room: string,
  save: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  if (![universe, world, room].every(validWamSegment)) throw new RoomAddressError(400, 'Invalid room address.');
  const { PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: token, PLAY_URL: play } = process.env;
  if (!storage || !token || !play) return save(db);
  try {
    return await db.$transaction(async tx => {
      const deadline = Date.now() + 11_000;
      const saved = await save(tx);
      // Validate the parent names from the same reservation and keep them stable through commit.
      // A parent renamed before this write invalidates the earlier address and permission check.
      const parents = await tx.$queryRaw<{ id: string }[]>`
        SELECT w.id FROM worlds w JOIN universes u ON u.id = w.universe_id
        WHERE w.id = ${saved.worldId} AND w.slug = ${world} AND u.slug = ${universe}
        FOR SHARE OF w, u`;
      if (!parents.length) throw new RoomAddressError(409, 'The world address changed. Reload before saving.');
      for (const { path } of roomWamAddresses(storage, new URL(play).hostname, universe, world, room)) {
        if (await checkWamExistsDirect(storage, path, token, deadline)) {
          throw new RoomAddressError(409, 'This address already has a saved map. Choose another room address.');
        }
      }
      return saved;
    }, { timeout: 12_000 });
  } catch (error) {
    if (error instanceof RoomAddressError) throw error;
    if (error instanceof Error && 'code' in error) {
      if (error.code === 'P2025') throw error;
      if (error.code === 'P2002') throw new RoomAddressError(409, 'Room address already in use.');
    }
    console.warn('Could not reserve the new room address:', error);
    throw new RoomAddressError(503, 'Could not check this room address. Please try again.');
  }
}

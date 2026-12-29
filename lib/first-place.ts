/**
 * Somebody with nowhere to build gets a universe and a world of their own, made along with their first room, so nobody
 * fills three forms before they have one (Khalid's yes, 23 Dec 2026). Both start members only: a new place never starts
 * as "anyone can enter".
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { prisma } from './db';
import { addressFromName } from './drafts';
import { validWamSegment } from './map-storage';
import { ADMIN_KEY, ensureBuiltInRoles, syncNewWorld } from './roles';
import { joinUniverse, roleIdsForTags } from './universe-members';

const WORLD_SELECT = {
  id: true,
  slug: true,
  name: true,
  universe: { select: { id: true, slug: true, name: true } },
} as const;

export type OwnWorld = Prisma.WorldGetPayload<{ select: typeof WORLD_SELECT }>;

/** A first name to call a place by. Never from an email address: names of places are seen by others. */
export function calledBy(name: string | null | undefined): string | null {
  const first = name?.trim().split(/\s+/)[0] ?? '';
  return first && !first.includes('@') ? first.slice(0, 40) : null;
}

async function freeUniverseSlug(tx: Prisma.TransactionClient, name: string | null): Promise<string> {
  const base = (name && addressFromName(name)) || 'universe';
  // The plain one, then numbered, then a random end: taken addresses are never written over.
  for (let n = 1; n <= 20; n += 1) {
    const slug = n === 1 ? base : `${base}-${n}`;
    if (validWamSegment(slug) && !(await tx.universe.findUnique({ where: { slug }, select: { id: true } }))) return slug;
  }
  return `universe-${crypto.randomUUID().slice(0, 8)}`;
}

/** The world this person's first room goes in: one of their own, made now if they have none. */
export async function ownWorld(
  user: { id: string; name?: string | null },
  db: PrismaClient = prisma,
  // Only a world in a universe they own: a place of their own never goes into somebody else's.
  { ownedOnly = false }: { ownedOnly?: boolean } = {},
): Promise<OwnWorld> {
  return db.$transaction(
    async (tx) => {
      // Two taps at once must not make two universes.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`first-place:${user.id}`}, 0))`;
      const world = await tx.world.findFirst({
        where: {
          OR: [
            { universe: { ownerId: user.id } },
            ...(ownedOnly ? [] : [{ members: { some: { userId: user.id, tags: { has: 'admin' } } } }]),
          ],
        },
        orderBy: { createdAt: 'asc' },
        select: WORLD_SELECT,
      });
      if (world) return world;

      const called = calledBy(user.name);
      let universe = await tx.universe.findFirst({
        where: { ownerId: user.id },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      if (!universe) {
        universe = await tx.universe.create({
          data: {
            slug: await freeUniverseSlug(tx, called),
            name: called ? `${called}'s universe` : 'My universe',
            ownerId: user.id,
            isPublic: false,
          },
          select: { id: true },
        });
        await ensureBuiltInRoles(tx, universe.id);
      }

      const created = await tx.world.create({
        data: { universeId: universe.id, slug: 'main', name: 'Main', isPublic: false },
        select: WORLD_SELECT,
      });
      // Like a world made on its own page: the maker is its Admin.
      const [adminRoleId] = await roleIdsForTags(tx, universe.id, [ADMIN_KEY]);
      const scope = { allWorlds: false, worldIds: [created.id] };
      await joinUniverse(tx, { universeId: universe.id, userId: user.id, worlds: scope, roles: [{ roleId: adminRoleId, scope }] });
      await syncNewWorld(tx, universe.id);
      return created;
    },
    { timeout: 60_000 },
  );
}

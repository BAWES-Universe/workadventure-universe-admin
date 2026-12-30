import { Prisma } from '@prisma/client';
import { shownName } from '@/lib/shown-name';

/**
 * The one credit rule (approved 23 Dec): an item names the person beside the Brick only while its owner's "Show my name" is on. The person is
 * named by their maker page name when they chose one, else the name they go by, never an email address. Where nothing may be named there is no
 * name at all, and the Brick's name stands alone: no stand-in phrase.
 */

/** The names of these people as others may read them, keyed by user id. Someone with none is left out. */
export async function shownPeople(db: Prisma.TransactionClient, userIds: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const ids = [...new Set(userIds)];
  if (!ids.length) return names;
  const users = await db.user.findMany({ where: { id: { in: ids }, isGuest: false }, select: { id: true, name: true } });
  const pages = await db.discoverMaker.findMany({ where: { userId: { in: ids }, enabled: true }, select: { userId: true, name: true } });
  const chosen = new Map(pages.map(page => [page.userId, page.name]));
  for (const user of users) {
    const name = shownName(chosen.get(user.id) ?? user.name);
    if (name) names.set(user.id, name);
  }
  return names;
}

/** The same rule inside a list's own query. `named` says whether this item may name its maker; `profiles` whether the maker tables exist yet. */
export function personFields(makerId: Prisma.Sql, named: Prisma.Sql, profiles: boolean) {
  const chosen = profiles
    ? Prisma.sql`(SELECT m."name" FROM "discover_makers" m WHERE m."user_id" = ${makerId} AND m."enabled")`
    : Prisma.sql`NULL::text`;
  const account = Prisma.sql`(SELECT NULLIF(btrim(p."name"), '') FROM "users" p WHERE p."id" = ${makerId} AND NOT p."is_guest" AND btrim(p."name") !~ '\\S@\\S+\\.\\S')`;
  const name = Prisma.sql`CASE WHEN ${named} THEN COALESCE(${chosen}, ${account}) END`;
  const handle = profiles
    ? Prisma.sql`CASE WHEN ${named} THEN (SELECT m."handle" FROM "discover_makers" m WHERE m."user_id" = ${makerId} AND m."enabled") END`
    : Prisma.sql`NULL::text`;
  return { name, handle };
}

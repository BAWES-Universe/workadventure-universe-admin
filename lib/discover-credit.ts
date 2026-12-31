import { Prisma } from '@prisma/client';
import { NAME_ON_PAGES_KEY } from '@/lib/people-settings';
import { shownName } from '@/lib/shown-name';

/**
 * The one credit rule (approved 30 Dec): a page someone shared names its owner beside the Brick until they turn off "Show my name on pages I
 * share" on Orbit's Sharing page, the pages published before that switch existed too. The person is named by their maker page name when they
 * wrote one and saved it for a page that is on, else the name they go by, never an email address. Where nothing may be named there is no name at all, and the Brick's name stands
 * alone: no stand-in phrase. The switch covers pages only: a Brick template or a collection names its maker as before.
 */

/**
 * Whether a page's stored name was written for it. A name that is still the one copied from the account follows the account; comparing the two
 * also holds for a save by the Orbit before this one, which changes the name and knows nothing of the copy.
 */
export const writtenName = (page: { name: string; copiedName: string | null }) => page.name !== page.copiedName;

/** The names of these people as others may read them, keyed by user id. Someone with none is left out. */
export async function shownPeople(db: Prisma.TransactionClient, userIds: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const ids = [...new Set(userIds)];
  if (!ids.length) return names;
  const users = await db.user.findMany({ where: { id: { in: ids }, isGuest: false }, select: { id: true, name: true } });
  const pages = await db.discoverMaker.findMany({ where: { userId: { in: ids }, enabled: true }, select: { userId: true, name: true, copiedName: true } });
  const chosen = new Map(pages.filter(writtenName).map(page => [page.userId, page.name]));
  for (const user of users) {
    const name = shownName(chosen.get(user.id) ?? user.name);
    if (name) names.set(user.id, name);
  }
  return names;
}

/** `shownPeople` as the owners of shared pages: without those who turned their name off. */
export async function pageOwners(db: Prisma.TransactionClient, userIds: string[]): Promise<Map<string, string>> {
  const names = await shownPeople(db, userIds);
  if (!names.size) return names;
  const rows = await db.userPreference.findMany({ where: { userId: { in: [...names.keys()] }, key: NAME_ON_PAGES_KEY }, select: { userId: true, value: true } });
  for (const row of rows) if (row.value === false) names.delete(row.userId);
  return names;
}

/** Whether this owner's shared pages may name them, inside a query: they may until the switch is stored off. */
export function namesOnPages(ownerId: Prisma.Sql) {
  return Prisma.sql`NOT EXISTS (SELECT 1 FROM "user_preferences" up WHERE up."user_id" = ${ownerId} AND up."key" = ${NAME_ON_PAGES_KEY} AND up."value" = 'false'::jsonb)`;
}

/** The same rule inside a list's own query. `named` says whether this item may name its maker; `profiles` whether the maker tables exist yet. */
export function personFields(makerId: Prisma.Sql, named: Prisma.Sql, profiles: boolean) {
  const chosen = profiles
    ? Prisma.sql`(SELECT m."name" FROM "discover_makers" m WHERE m."user_id" = ${makerId} AND m."name" IS DISTINCT FROM m."copied_name" AND m."enabled")`
    : Prisma.sql`NULL::text`;
  const account = Prisma.sql`(SELECT NULLIF(btrim(p."name"), '') FROM "users" p WHERE p."id" = ${makerId} AND NOT p."is_guest" AND btrim(p."name") !~ '\\S@\\S+\\.\\S')`;
  const name = Prisma.sql`CASE WHEN ${named} THEN COALESCE(${chosen}, ${account}) END`;
  const handle = profiles
    ? Prisma.sql`CASE WHEN (${name}) IS NOT NULL THEN (SELECT m."handle" FROM "discover_makers" m WHERE m."user_id" = ${makerId}) END`
    : Prisma.sql`NULL::text`;
  return { name, handle };
}

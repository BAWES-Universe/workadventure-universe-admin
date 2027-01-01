import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { confirmReadyMade } from '@/lib/app-adapter/confirm';
import { readOverrides, type AppOverride } from '@/lib/app-adapter/settings';
import { GROUPS } from '@/lib/provider-apps/groups';
import { closeNames, likeEscape, queryWords } from '@/lib/provider-apps/search';
import { effectiveConnect, type Connect } from '@/lib/provider-apps/values';
import { ensureProviderApps, forgetAfterRefresh } from '@/lib/provider-apps/refresh';
import { ownSignInKeys, ownSignInWords, ownSignIns, theirConnection, type OwnSignIn } from '@/lib/app-own-sign-in-read';

/**
 * What a person sees of the Apps: one directory of every App on the provider's list (cached in `provider_apps`), searched, grouped and
 * paged on the server. Never the provider's name, never a list of thousands in one answer.
 */

export const PAGE_DEFAULT = 50;
export const PAGE_MAX = 100;
export const POPULAR_MAX = 12;
/** A person typing a word the search finds nothing for: the names are read once and kept for a few minutes, to forgive a typo. */
/** How many near names a forgiven search weighs at most (all of them can be paged). */
const CLOSE_MAX = 500;
let namesKeepMs = process.env.JEST_WORKER_ID ? 0 : 5 * 60_000;

export interface DirectoryApp {
  key: string;
  name: string;
  blurb: string;
  groups: string[];
  connect: Connect;
  /** Orbit's own address of the logo (the game never names the provider's host); null when there is none. */
  logo: string | null;
  /** How many things the App can do, as the provider counts them. */
  actions: number;
  connectionId: string | null;
  asked: boolean;
  /** Only while the App signs people in on its own (lib/app-own-sign-in.ts): where the sign-in connects, and whether that address is secure. */
  ownSignIn?: { host: string; secure: boolean };
}

interface Row {
  key: string;
  name: string;
  blurb: string;
  groups: string[];
  connect: string;
  logo_url: string | null;
  actions_count: number;
  used: bigint | number;
  total?: bigint | number;
}

export const logoPath = (key: string): string => `/api/me/apps/logo/${encodeURIComponent(key)}`;

const disabledKeys = (overrides: Map<string, AppOverride>): string[] => [...overrides].filter(([, override]) => override.enabled === false).map(([key]) => key);

/** What a person has of these Apps: their connection of each, what they asked for, and which of them have their own sign-in. */
export interface Theirs {
  connections: Map<string, string>;
  asked: Set<string>;
  own: Map<string, OwnSignIn>;
}

/** What the card of an App shows, with what a super admin changed (the name, a sign-in setup of their own) laid over it. */
function present(row: Row, overrides: Map<string, AppOverride>, mine: Theirs): DirectoryApp {
  const override = overrides.get(row.key);
  const ownSignIn = ownSignInWords(mine.own.get(row.key));
  return {
    key: row.key,
    name: override?.name ?? row.name,
    blurb: row.blurb,
    groups: row.groups,
    connect: ownSignIn ? 'signIn' : effectiveConnect(row.connect, !!override?.authConfigId),
    logo: row.logo_url ? logoPath(row.key) : null,
    actions: row.actions_count,
    connectionId: mine.connections.get(row.key) ?? null,
    asked: mine.asked.has(row.key),
    ...(ownSignIn ? { ownSignIn } : {}),
  };
}

export async function mineFor(ownerId: string, keys: readonly string[]): Promise<Theirs> {
  if (keys.length === 0) return { connections: new Map(), asked: new Set(), own: new Map() };
  const own = await ownSignIns(keys);
  const [readyMade, ownMade, asks] = await Promise.all([
    prisma.appConnection.findMany({ where: { ownerId, providerToolkit: { in: [...keys] } } }),
    own.size > 0 ? prisma.appConnection.findMany({ where: { ownerId, catalogKey: { in: [...own.keys()] } } }) : Promise.resolve([]),
    prisma.appSetupAsk.findMany({ where: { personId: ownerId, appKey: { in: [...keys] } }, select: { appKey: true } }),
  ]);
  const byToolkit = new Map(readyMade.map((row) => [row.providerToolkit as string, row]));
  const byKey = new Map(ownMade.map((row) => [row.catalogKey as string, row]));
  const connections = new Map<string, string>();
  for (const key of keys) {
    const theirs = theirConnection(own.get(key), byToolkit.get(key), byKey.get(key));
    if (theirs) connections.set(key, theirs.id);
    // A ready-made sign-in they finished stays theirs, lost or not: connecting goes that way again, so nothing is said of the App's own
    if (byToolkit.get(key)?.providerConfirmedAt) own.delete(key);
  }
  return { connections, asked: new Set(asks.map((row) => row.appKey)), own };
}

let namesKept: { at: number; names: { key: string; nameKey: string; groups: string[] }[] } | null = null;
async function allNames() {
  if (namesKept && Date.now() - namesKept.at < namesKeepMs) return namesKept.names;
  const names = await prisma.providerApp.findMany({ where: { duplicateOf: null }, select: { key: true, nameKey: true, groups: true } });
  namesKept = { at: Date.now(), names };
  return names;
}
export function forgetNames(): void {
  namesKept = null;
}
forgetAfterRefresh(forgetNames);
/** Tests only: how long the names are kept (0 in a test worker unless set). */
export function keepNamesForTests(ms: number): void {
  namesKeepMs = ms;
  namesKept = null;
}

/** How many people have connected the App (one row of connections each), counted once for the whole list with the index on the App's key. */
const used = Prisma.sql`COALESCE(u."n", 0)`;
const usedJoin = Prisma.sql`LEFT JOIN (SELECT "provider_toolkit" AS k, COUNT(*) AS n FROM "app_connections" WHERE "provider_toolkit" IS NOT NULL GROUP BY "provider_toolkit") u ON u.k = p."key"`;

export interface DirectoryQuery {
  ownerId: string;
  q?: string;
  group?: string;
  cursor?: string | null;
  limit?: number;
}

/** A cursor is only where the next page starts (a number, opaque to the game). Anything else starts at the beginning. */
const offsetOf = (cursor: string | null | undefined): number => {
  const n = cursor && /^[0-9]{1,6}$/.test(cursor) ? Number(cursor) : 0;
  return n;
};

/**
 * One page of the directory. Without a search: the most connected in Universe first, then the provider's own order. With one: a name that
 * starts with it, then a name that holds it, then the App's key, then its description; and a typo is forgiven when nothing else is found.
 * Apps a super admin turned off are not here, and an App listed twice under one name shows once.
 */
export async function directoryPage(query: DirectoryQuery): Promise<{ total: number; apps: DirectoryApp[]; nextCursor: string | null }> {
  await ensureProviderApps(25_000);
  const overrides = await readOverrides();
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? PAGE_DEFAULT) || PAGE_DEFAULT, 1), PAGE_MAX);
  const offset = offsetOf(query.cursor);
  const { rows, total } = await searchRows({ q: query.q ?? '', group: query.group, offset, limit }, overrides);
  const mine = await mineFor(query.ownerId, rows.map((row) => row.key));
  const apps = rows.map((row) => present(row, overrides, mine));
  const next = offset + rows.length;
  return { total, apps, nextCursor: rows.length === limit && next < total ? String(next) : null };
}

/** The rows of one page: the search itself (see directoryPage), with no person's own data on them. */
async function searchRows(query: { q: string; group?: string; offset: number; limit: number; skipSetup?: boolean; includeDisabled?: boolean }, overrides: Map<string, AppOverride>): Promise<{ rows: Row[]; total: number }> {
  const { offset, limit } = query;
  const off = query.includeDisabled ? [] : disabledKeys(overrides);
  const { phrase, tokens } = queryWords(query.q);
  const base: Prisma.Sql[] = [Prisma.sql`p."duplicate_of" IS NULL`];
  if (off.length > 0) base.push(Prisma.sql`p."key" <> ALL(${off}::text[])`);
  if (query.group) base.push(Prisma.sql`${query.group} = ANY(p."groups")`);
  if (query.skipSetup) {
    const withSetup = [...[...overrides].filter(([, override]) => override.authConfigId).map(([key]) => key), ...(await ownSignInKeys())];
    base.push(Prisma.sql`(p."connect" <> 'setup' OR p."key" = ANY(${withSetup}::text[]))`);
  }

  // A page and how many Apps match in all. The total comes with the rows; a page with none (a cursor past the end, or Apps gone since) reads it by
  // itself, so it is the number of matches and not 0
  const run = async (extra: Prisma.Sql[], rank: Prisma.Sql | null, order: Prisma.Sql): Promise<{ rows: Row[]; total: number }> => {
    const where = Prisma.join([...base, ...extra], ' AND ');
    const rows = await prisma.$queryRaw<Row[]>(Prisma.sql`
      SELECT p."key", p."name", p."blurb", p."groups", p."connect", p."logo_url", p."actions_count", ${used} AS used, COUNT(*) OVER() AS total
      FROM "provider_apps" p ${usedJoin} WHERE ${where}
      ORDER BY ${rank ? Prisma.sql`${rank}, ${order}` : order} LIMIT ${limit} OFFSET ${offset}`);
    if (rows.length > 0) return { rows, total: Number(rows[0].total) };
    const counted = await prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`SELECT COUNT(*) AS n FROM "provider_apps" p WHERE ${where}`);
    return { rows, total: Number(counted[0]?.n ?? 0) };
  };
  const popularity = Prisma.sql`${used} DESC, p."provider_order" ASC, p."key" ASC`;

  if (tokens.length === 0) return run([], null, popularity);
  const like = (text: string) => `%${likeEscape(text)}%`;
  const renamed = [...overrides].filter(([, override]) => override.name && queryWords(override.name).phrase.includes(phrase)).map(([key]) => key);
  const each = tokens.map((token) => Prisma.sql`(p."name_key" LIKE ${like(token)} OR p."slug_key" LIKE ${like(token)} OR lower(p."blurb") LIKE ${like(token)})`);
  const match = renamed.length > 0 ? Prisma.sql`(${Prisma.join(each, ' AND ')} OR p."key" = ANY(${renamed}::text[]))` : Prisma.sql`(${Prisma.join(each, ' AND ')})`;
  const rank = Prisma.sql`CASE
    WHEN p."name_key" = ${phrase} THEN 0
    WHEN p."name_key" LIKE ${`${likeEscape(phrase)}%`} THEN 1
    WHEN p."name_key" LIKE ${like(phrase)} THEN 2
    WHEN p."slug_key" LIKE ${like(phrase.replace(/[^a-z0-9]+/g, ''))} THEN 3
    WHEN lower(p."blurb") LIKE ${like(phrase)} THEN 4
    ELSE 5 END`;
  const found = await run([match], rank, popularity);
  // Nothing holds it (on any page: the page is empty and the matches are none): a typo is forgiven, nearest name first, and the pages are of
  // that same list. Only Apps that can be shown are weighed, so ones turned off or in another group never take the places of those that can.
  if (found.total === 0) {
    const shown = (await allNames()).filter((app) => !off.includes(app.key) && (!query.group || app.groups.includes(query.group)));
    const close = closeNames(phrase, shown, CLOSE_MAX);
    if (close.length > 0) return run([Prisma.sql`p."key" = ANY(${close}::text[])`], Prisma.sql`array_position(${close}::text[], p."key")`, popularity);
  }
  return found;
}

/** The first Apps of a search (or the most connected, with none): for a short offer in chat. Apps that need a setup are left out. Names carry what a super admin changed. */
export async function topApps(q: string, limit: number, options: { withSetup?: boolean; includeDisabled?: boolean } = {}): Promise<{ key: string; name: string }[]> {
  await ensureProviderApps(25_000);
  const overrides = await readOverrides();
  const { rows } = await searchRows({ q, offset: 0, limit, skipSetup: !options.withSetup, includeDisabled: options.includeDisabled }, overrides);
  return rows
    .map((row) => ({ key: row.key, name: overrides.get(row.key)?.name ?? row.name }));
}

/** How many Apps are in each group, and the most connected ones. */
export async function directoryGroups(ownerId: string): Promise<{ total: number; groups: { key: string; name: string; count: number }[]; popular: DirectoryApp[] }> {
  await ensureProviderApps(25_000);
  const overrides = await readOverrides();
  const off = disabledKeys(overrides);
  const shown = off.length > 0 ? Prisma.sql`"duplicate_of" IS NULL AND "key" <> ALL(${off}::text[])` : Prisma.sql`"duplicate_of" IS NULL`;
  const [counts, totals, popularRows] = await Promise.all([
    prisma.$queryRaw<{ g: string; n: bigint }[]>(Prisma.sql`SELECT g, COUNT(*) AS n FROM "provider_apps", unnest("groups") AS g WHERE ${shown} GROUP BY g`),
    prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`SELECT COUNT(*) AS n FROM "provider_apps" WHERE ${shown}`),
    prisma.$queryRaw<Row[]>(Prisma.sql`
      SELECT p."key", p."name", p."blurb", p."groups", p."connect", p."logo_url", p."actions_count", ${used} AS used
      FROM "provider_apps" p ${usedJoin} WHERE p."duplicate_of" IS NULL ${off.length > 0 ? Prisma.sql`AND p."key" <> ALL(${off}::text[])` : Prisma.empty}
      ORDER BY ${used} DESC, p."provider_order" ASC, p."key" ASC LIMIT ${POPULAR_MAX}`),
  ]);
  const byGroup = new Map(counts.map((row) => [row.g, Number(row.n)]));
  const mine = await mineFor(ownerId, popularRows.map((row) => row.key));
  return {
    total: Number(totals[0]?.n ?? 0),
    groups: GROUPS.map((group) => ({ key: group.key, name: group.name, count: byGroup.get(group.key) ?? 0 })).filter((group) => group.count > 0),
    popular: popularRows.map((row) => present(row, overrides, mine)),
  };
}

/** The same response budget as the App detail. A late answer is still recorded for the next request. */
export const DETAIL_WAIT_MS = 4_000;

export async function checkPending(connection: Parameters<typeof confirmReadyMade>[0], waitMs = DETAIL_WAIT_MS): Promise<Date | null | 'slow'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([confirmReadyMade(connection), new Promise<'slow'>((resolve) => (timer = setTimeout(() => resolve('slow'), waitMs)))]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The short list older game clients ask for: Apps that connect with one tap or with nothing (and ones a super admin gave a sign-in setup of
 * their own), plus every App the person has connected themselves whatever its way in. Apps a super admin turned off are left out, and an
 * App a super admin added by hand (the provider does not list it) is there under the name given.
 * An App with its own sign-in on is left out until they have finished a ready-made sign-in of it: this list connects with one tap, and where
 * the App's own sign-in goes is said on the App's own page first.
 */
export async function connectableForPerson(ownerId: string): Promise<{ key: string; name: string; connectionId: string | null }[]> {
  await ensureProviderApps(25_000);
  const overrides = await readOverrides();
  const withSetup = [...overrides].filter(([, override]) => override.authConfigId && override.enabled !== false).map(([key]) => key);
  const mineRows = await prisma.appConnection.findMany({ where: { ownerId, providerToolkit: { not: null } }, select: { id: true, source: true, providerAccountId: true, providerToolkit: true, providerConfirmedAt: true } });
  const signedInReadyMade = new Set(mineRows.flatMap((row) => (row.providerToolkit && row.providerConfirmedAt ? [row.providerToolkit] : [])));
  const connections = new Map(mineRows.flatMap((row) => (row.providerToolkit ? [[row.providerToolkit, row.id] as const] : [])));
  const own = [...connections.keys()];
  const rows = await prisma.providerApp.findMany({
    where: { OR: [{ duplicateOf: null, connect: { in: ['none', 'signIn'] } }, { key: { in: [...withSetup, ...own] } }] },
    select: { key: true, name: true },
  });
  const found = new Map<string, string>(rows.map((row) => [row.key, row.name]));
  // Added by hand, under the name given
  // (not an App the provider lists: one it lists and that is left out above, such as one that needs a setup that is not done, stays left out)
  const listed = new Set((await prisma.providerApp.findMany({ where: { key: { in: [...overrides.keys()] } }, select: { key: true } })).map((row) => row.key));
  for (const [key, override] of overrides) if (override.name && !found.has(key) && !listed.has(key) && (override.enabled ?? true)) found.set(key, override.name);
  const ownOn = new Set(await ownSignInKeys());
  // Only revisit sign-ins that would otherwise disappear from this person's list.
  await Promise.all(mineRows.map(async (row) => {
    const key = row.providerToolkit;
    if (!key || row.providerConfirmedAt || !ownOn.has(key) || !found.has(key) || overrides.get(key)?.enabled === false) return;
    const confirmed = await checkPending(row);
    if (confirmed && confirmed !== 'slow') signedInReadyMade.add(key);
  }));
  const apps: { key: string; name: string; connectionId: string | null }[] = [];
  for (const [key, listedName] of found) {
    const override = overrides.get(key);
    if (override?.enabled === false) continue;
    if (ownOn.has(key) && !signedInReadyMade.has(key)) continue;
    apps.push({ key, name: override?.name ?? listedName, connectionId: connections.get(key) ?? null });
  }
  return apps.sort((a, b) => a.name.localeCompare(b.name));
}

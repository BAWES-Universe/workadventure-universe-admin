import { Prisma, type AppCatalogEntry } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { createMcpServerSchema } from '@/lib/mcp/server-input';
import { AppConnectionError, createConnection, disconnectLockedConnections } from '@/lib/app-connections';
import type { CheckedKey } from '@/lib/app-link-check';
import { forgetCodesEndedFor } from '@/lib/app-codes-ended';
import { syncToolSignInNotices } from '@/lib/tool-signin';
import { addedConnectionAddress, readActions } from '@/lib/added-apps/values';
import { getGitHubApp } from '@/lib/github/app';
import { connectGitHub, GITHUB_BLURB, GITHUB_CATALOG_KEY, GITHUB_ROW_KEY } from '@/lib/github/connection';

/**
 * The apps a person can connect with one tap (game #2001, "Connect another"): a list a super admin keeps in Orbit, never
 * written in code. Until a ready-made adapter is on (a separate step that needs Khalid's own OK), the list holds only apps that
 * sign in through their own official link, or need no sign-in. An app that is not here can still be added by its link.
 *
 * An entry holds what that sign-in needs, encrypted, and it never leaves Orbit: a person sees only its name, its one line, its
 * icon and whether they have connected it. Connecting makes a connection that is theirs alone (`source: listed`); nothing is
 * shared between people, and a person has at most one connection made from an entry.
 */

const KEY = /^[a-z0-9][a-z0-9-]{0,59}$/;

/** The answer to connecting an App that needs the person's own key, without one. */
export const KEY_NEEDED = 'key_needed';

/** The only names a listed app's sign-in setup may carry: how to start a sign-in, never a token a sign-in produces. */
const PROVIDER_SETUP_FIELDS = new Set(['clientId', 'clientSecret', 'tokenAuthMethod', 'authorizeUrl', 'tokenUrl', 'scopes', 'scopesSupported', 'revocationUrl']);

function onlyProviderSetup(authConfig: string | null | undefined): boolean {
  if (!authConfig) return true;
  try {
    const parsed: unknown = JSON.parse(authConfig);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    const setup = parsed as Record<string, unknown>;
    if (!Object.keys(setup).every((name) => PROVIDER_SETUP_FIELDS.has(name))) return false;
    // A wrong type here would break the sign-in for everyone who taps Connect (the scopes are split as a string)
    if (setup.scopes !== undefined && setup.scopes !== null && typeof setup.scopes !== 'string') return false;
    const supported = setup.scopesSupported;
    return supported === undefined || supported === null || (Array.isArray(supported) && supported.every((scope) => typeof scope === 'string'));
  } catch {
    return false;
  }
}

export const catalogEntrySchema = createMcpServerSchema
  .safeExtend({
    key: z
      .string()
      .trim()
      .regex(KEY, 'key must be lower case letters, digits and dashes')
      // The built-in GitHub entry is not in this list: a listed one with its name would stand in for it
      .refine((key) => key !== 'github', 'github is the built-in App and cannot be listed again'),
    blurb: z.string().trim().min(1).max(200),
    icon: z.string().trim().regex(/^[a-z0-9-]{1,60}$/).default('plug'),
    sortOrder: z.number().int().min(-1000).max(1000).default(0),
  })
  // A key or token in the list would be one key for everyone: only apps that sign in on their own page, or need none
  .refine((entry) => entry.authType === 'oauth' || entry.authType === 'none', { path: ['authType'], message: 'A listed app signs in on its own page or needs no sign-in' })
  // The sign-in setup may hold only what sets a sign-in up. A token (access, refresh, expiry, anything a person's own sign-in writes)
  // would be copied into every connection made from the entry and shared by everyone who taps Connect
  .refine((entry) => entry.authType !== 'oauth' || onlyProviderSetup(entry.authConfig), { path: ['authConfig'], message: 'A listed app may hold only its sign-in setup, never a token' })
  .refine((entry) => entry.authType !== 'none' || !entry.authConfig, { path: ['authConfig'], message: 'An app that needs no sign-in has no sign-in setup' })
  // Extra headers would be copied into every person's connection like a token would, and can carry a key the same way
  .refine((entry) => !entry.headers || Object.keys(entry.headers).length === 0, { path: ['headers'], message: 'A listed app takes no extra headers' });

export const catalogPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(255).optional(),
    blurb: z.string().trim().min(1).max(200).optional(),
    icon: z.string().trim().regex(/^[a-z0-9-]{1,60}$/).optional(),
    enabled: z.boolean().optional(),
    sortOrder: z.number().int().min(-1000).max(1000).optional(),
  })
  .strict();

/** What a super admin sees of an entry: never the way in itself. */
export interface CatalogAdminView {
  id: string;
  key: string;
  name: string;
  blurb: string;
  icon: string;
  serverUrl: string;
  authType: string;
  enabled: boolean;
  sortOrder: number;
}

const adminView = (entry: AppCatalogEntry): CatalogAdminView => ({
  id: entry.id,
  key: entry.key,
  name: entry.name,
  blurb: entry.blurb,
  icon: entry.icon,
  serverUrl: entry.serverUrl,
  authType: entry.authType,
  enabled: entry.enabled,
  sortOrder: entry.sortOrder,
});

export async function listCatalogForAdmin(): Promise<CatalogAdminView[]> {
  // An App's own sign-in is set on that App's page (lib/app-own-sign-in.ts), never on this list
  return (await prisma.appCatalogEntry.findMany({ where: { ownSignIn: false }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] })).map(adminView);
}

export async function addCatalogEntry(input: z.infer<typeof catalogEntrySchema>): Promise<CatalogAdminView | 'taken'> {
  try {
    // A row of an App's own sign-in with no address is only an off choice saved before anything was set up: it is on no list, so it gives
    // way to the entry. In one step, so that a first save still asking the address finds the key held and leaves the entry as it is
    const [, entry] = await prisma.$transaction([
      prisma.appCatalogEntry.deleteMany({ where: { key: input.key, ownSignIn: true, serverUrl: '' } }),
      prisma.appCatalogEntry.create({
        data: {
          key: input.key,
          name: input.name,
          blurb: input.blurb,
          icon: input.icon,
          serverUrl: input.serverUrl,
          authType: input.authType,
          authConfig: input.authConfig ? encryptApiKey(input.authConfig) : null,
          headers: input.headers ?? undefined,
          enabled: input.enabled,
          sortOrder: input.sortOrder,
        },
      }),
    ]);
    return adminView(entry);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return 'taken';
    throw error;
  }
}

export async function changeCatalogEntry(id: string, patch: z.infer<typeof catalogPatchSchema>): Promise<CatalogAdminView | null> {
  // The row that was written is the one answered (a second change between a write and a read would be someone else's)
  try {
    return adminView(await prisma.appCatalogEntry.update({ where: { id, ownSignIn: false }, data: patch }));
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') return null;
    throw error;
  }
}

/**
 * Takes an App off the list. Personal connections keep working, but they let go of the entry's
 * key in the same step: a new entry that later takes the same key is a different app, and must not count them as connected to it
 * or hold them to the old link.
 */
export async function removeCatalogEntry(id: string): Promise<boolean> {
  const bots = await prisma.$transaction(async (tx) => {
    // The entry's row is held first, so a person's Connect that is making a connection from it (which holds the same row shared)
    // finishes before the connections are let go, and one that starts after finds the entry gone
    const locked = await tx.$queryRaw<{ key: string }[]>`SELECT "key" FROM "app_catalog_entries" WHERE "id" = ${id} AND "own_sign_in" = false FOR UPDATE`;
    const entry = locked[0];
    if (!entry) return null;
    // Read after the catalog lock. A grant that started while this waited belongs to the removal too.
    const paid = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM app_connections WHERE catalog_key = ${entry.key} AND source = 'universe' ORDER BY id FOR UPDATE`;
    const affected = await disconnectLockedConnections(tx, paid.map((connection) => connection.id));
    await tx.appConnection.updateMany({ where: { catalogKey: entry.key }, data: { catalogKey: null } });
    await forgetCodesEndedFor(entry.key, tx);
    await tx.addedAppGiven.deleteMany({ where: { entryKey: entry.key } });
    await tx.appCatalogEntry.delete({ where: { id } });
    return affected;
  });
  if (!bots) return false;
  for (const botId of bots) await syncToolSignInNotices(botId);
  return true;
}

/** One row of "Connect another": what a person may know of an app on the list. */
export interface CatalogRow {
  key: string;
  name: string;
  blurb: string;
  icon: string;
  /** The id of their connection made from it, when they have one. */
  connectionId: string | null;
  /** Who makes it, for an App a super admin added and said so. */
  company?: string;
  /** Connecting it needs their own key: `POST /api/me/apps { catalogKey, key }`. */
  needsKey?: true;
  /** Connecting it opens no window: there is no sign-in page to go to. */
  noSignIn?: true;
  /** Universe's key is used and each use is paid from their Instant Apps credit: the least and the most a paid use costs, in micros. */
  paid?: { fromMicros: number; toMicros: number };
}

/** What a person is told about using an App a super admin added: who makes it, whether it needs their key, what a use costs. */
export function howItIsUsed(entry: Pick<AppCatalogEntry, 'access' | 'authType' | 'company' | 'actions'>): Pick<CatalogRow, 'company' | 'needsKey' | 'noSignIn' | 'paid'> {
  const prices = entry.access === 'universe' ? readActions(entry.actions).flatMap((action) => (action.priceMicros > 0 ? [action.priceMicros] : [])) : [];
  return {
    ...(entry.company ? { company: entry.company } : {}),
    ...(entry.access === 'own_key' ? { needsKey: true as const } : {}),
    ...(entry.access === 'universe' || (entry.access !== 'own_key' && entry.authType === 'none') ? { noSignIn: true as const } : {}),
    ...(prices.length > 0 ? { paid: { fromMicros: Math.min(...prices), toMicros: Math.max(...prices) } } : {}),
  };
}

/**
 * The list a person sees, narrowed by what they typed (the name, the line under it or the key, any case). Apps that are off
 * are not shown. Their own connected apps come from `listConnections`; the app search shows both.
 */
export async function listCatalogForPerson(ownerId: string, query?: string): Promise<CatalogRow[]> {
  const q = query?.trim();
  const [entries, mine] = await Promise.all([
    prisma.appCatalogEntry.findMany({
      where: {
        enabled: true,
        // An App of the directory with its own sign-in is reached from its own page, never listed a second time here
        ownSignIn: false,
        ...(q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { blurb: { contains: q, mode: 'insensitive' } }, { key: { contains: q, mode: 'insensitive' } }] } : {}),
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    }),
    prisma.appConnection.findMany({ where: { ownerId, catalogKey: { not: null } }, select: { id: true, catalogKey: true } }),
  ]);
  const connected = new Map(mine.map((row) => [row.catalogKey as string, row.id]));
  const rows: CatalogRow[] = entries.map((entry) => ({ key: entry.key, name: entry.name, blurb: entry.blurb, icon: entry.icon, connectionId: connected.get(entry.key) ?? null, ...howItIsUsed(entry) }));
  // GitHub, through Universe's own GitHub App (game #2041), once a super admin has made it: always first, for everyone
  if (!(await getGitHubApp())) return rows;
  const github: CatalogRow = { key: GITHUB_ROW_KEY, name: 'GitHub', blurb: GITHUB_BLURB, icon: 'github', connectionId: connected.get(GITHUB_CATALOG_KEY) ?? null };
  const wanted = !q || [github.name, github.blurb, github.key].some((field) => field.toLowerCase().includes(q.toLowerCase()));
  return [...(wanted ? [github] : []), ...rows.filter((row) => row.key !== GITHUB_ROW_KEY)];
}

/**
 * "Connect" on a listed app: a connection for this person, with the entry's link and sign-in, and no Brick using it yet. Asked
 * twice (or twice at once), the second answer is the first connection. Null when the app is not on the list or is off, and for an App's own
 * sign-in unless `ownSignIn` says the caller is its page.
 */
export async function connectFromCatalog(ownerId: string, key: string, options: { secret?: string; checked?: CheckedKey; ownSignIn?: boolean } = {}): Promise<{ id: string; created: boolean } | null> {
  const { secret, checked } = options;
  // The GitHub row is Universe's own GitHub App once it is made (game #2041); the person signs in next
  if (key === GITHUB_ROW_KEY && (await getGitHubApp())) return connectGitHub(ownerId);
  try {
    // The entry is read and held shared while the connection is made, so removing it at the same moment either waits for this
    // or is waited for: a connection is never made from an entry that is already gone
    return await prisma.$transaction(async (tx) => {
      // An App's own sign-in is reached from the App's page alone, which checks the App is one the person may use (lib/app-own-sign-in.ts)
      const own = !!options.ownSignIn;
      const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "app_catalog_entries" WHERE "key" = ${key} AND (("own_sign_in" = false AND "enabled" = true) OR (${own} AND "own_sign_in" = true AND "own_sign_in_on" = true)) FOR SHARE`;
      if (rows.length === 0) return null;
      const entry = await tx.appCatalogEntry.findUniqueOrThrow({ where: { id: rows[0].id } });
      const existing = await tx.appConnection.findFirst({ where: { ownerId, catalogKey: key }, select: { id: true } });
      if (existing) return { id: existing.id, created: false };
      // An App with each person's own key (lib/added-apps) can't be connected without it
      if (entry.access === 'own_key' && (!secret || !checked)) throw new AppConnectionError(409, KEY_NEEDED);
      // A key was checked before taking this lock. A changed or replaced entry needs a fresh check.
      if (checked && (entry.access !== 'own_key' || checked.entryId !== entry.id || checked.revision.getTime() !== entry.updatedAt.getTime())) throw new AppConnectionError(409, KEY_NEEDED);
      const way =
        entry.access === 'universe'
          ? // Universe's key and the App's address stay in the entry: the connection holds neither, and every use goes through Orbit
            { serverUrl: addedConnectionAddress(key), authType: 'none' as const, authConfig: null, source: 'universe' as const }
          : {
              serverUrl: entry.serverUrl,
              authType: checked?.authType ?? (entry.authType as 'oauth' | 'none' | 'bearer'),
              authConfig: entry.access === 'own_key' ? (secret ?? null) : entry.authConfig ? decryptApiKey(entry.authConfig) : null,
              headers: (entry.headers as Record<string, string> | null) ?? undefined,
              source: 'listed' as const,
            };
      const connection = await createConnection(ownerId, { name: entry.name, ...way, catalogKey: key }, tx);
      return { id: connection.id, created: true };
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const winner = await prisma.appConnection.findFirst({ where: { ownerId, catalogKey: key }, select: { id: true } });
      if (winner) return { id: winner.id, created: false };
    }
    throw error;
  }
}

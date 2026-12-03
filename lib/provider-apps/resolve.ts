import { prisma } from '@/lib/db';
import { isTurnedOffNow, readOverrides } from '@/lib/app-adapter/settings';
import { asksFirstApp } from '@/lib/app-actions/sort';
import { effectiveConnect, type Connect } from '@/lib/provider-apps/values';

/**
 * One App as Orbit uses it: the cached row of the provider's list (by key, indexed, never a scan of the list) with what a super admin
 * changed laid over it. This is what "is it on", "how does it connect" and "what does a use cost" all read.
 */

export interface ResolvedApp {
  key: string;
  name: string;
  blurb: string;
  groups: string[];
  /** How the provider connects it, before a super admin's own setup. */
  baseConnect: Connect;
  /** How a person connects it now (a super admin's own sign-in setup makes it one tap). */
  connect: Connect;
  authSchemes: string[];
  logoUrl: string | null;
  actionsCount: number;
  /** A sign-in setup of a super admin's own. */
  authConfigId: string | null;
  enabled: boolean;
  /** The provider lists it (false for one a super admin added by hand). */
  fromProvider: boolean;
}

const KEEP_MS = process.env.JEST_WORKER_ID ? 0 : 30_000;
const MAX_KEPT = 5_000;
const kept = new Map<string, { at: number; row: Awaited<ReturnType<typeof read>> }>();
// Bumped by every forget: a read that began before one may be older than the refresh that forgot, so it is used once and not kept
let generation = 0;

/** For tests and a refresh: rows kept in memory are read again. */
export function forgetProviderRows(): void {
  generation += 1;
  kept.clear();
}

const read = (key: string) => prisma.providerApp.findUnique({ where: { key } });

/**
 * An App not found while the list has never been read (a new Universe, or the first moments after this change): the list is read first
 * (waited for, a short while), so an App people already connected does not stop for the minutes before anyone opens the directory.
 */
async function readFirstTime(key: string) {
  const row = await read(key);
  if (row) return row;
  try {
    const sync = await prisma.providerAppSync.findUnique({ where: { id: 'main' }, select: { refreshedAt: true } });
    if (sync?.refreshedAt) return null;
    const { ensureProviderApps } = await import('@/lib/provider-apps/refresh');
    await ensureProviderApps(25_000);
    return await read(key);
  } catch {
    return null;
  }
}

const listWasRead = async (): Promise<boolean> => {
  try {
    return !!(await prisma.providerAppSync.findUnique({ where: { id: 'main' }, select: { refreshedAt: true } }))?.refreshedAt;
  } catch {
    return false;
  }
};

async function rowOf(key: string) {
  const hit = kept.get(key);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.row;
  const before = generation;
  const row = await readFirstTime(key);
  if (before !== generation) return row;
  // Not found, and the list was never read (or could not be): the answer is only for now. Kept, it would hide an App for the whole of KEEP_MS after the list arrives.
  if (!row && !(await listWasRead())) return row;
  if (kept.size >= MAX_KEPT) kept.clear();
  kept.set(key, { at: Date.now(), row });
  return row;
}

type Row = NonNullable<Awaited<ReturnType<typeof read>>>;

export function resolveFrom(key: string, row: Row | null, override: { name?: string; authConfigId?: string; enabled?: boolean } | undefined): ResolvedApp | null {
  const name = override?.name ?? row?.name;
  // An App the provider does not list needs a name (a super admin's) to be one
  if (!name) return null;
  const baseConnect = ((row?.connect as Connect | undefined) ?? 'signIn') as Connect;
  // An App that needs no sign-in has no sign-in setup to put in place: one saved for it before is not used (no sign-in is started, no own rate)
  const authConfigId = baseConnect === 'none' ? null : (override?.authConfigId ?? null);
  return {
    key,
    name,
    blurb: row?.blurb ?? '',
    groups: row?.groups ?? ['other'],
    baseConnect,
    connect: effectiveConnect(baseConnect, authConfigId !== null),
    authSchemes: row?.authSchemes ?? [],
    logoUrl: row?.logoUrl ?? null,
    actionsCount: row?.actionsCount ?? 0,
    authConfigId,
    enabled: override?.enabled ?? true,
    fromProvider: !!row,
  };
}

/** The App with this key, or null when it is not listed (and no super admin added it). */
export async function resolveApp(key: string): Promise<ResolvedApp | null> {
  const [row, overrides] = await Promise.all([rowOf(key), readOverrides()]);
  return resolveFrom(key, row, overrides.get(key));
}

/** The App with this key when it is listed and not turned off. */
export async function resolveOnApp(key: string): Promise<ResolvedApp | null> {
  const app = await resolveApp(key);
  if (!app?.enabled) return null;
  // A money or social media App is checked against the setting itself, not what this process kept a few seconds ago: a turn-off stops the next
  // connect and the next use at once, everywhere. (Other Apps follow within the few seconds the setting is kept.)
  if (asksFirstApp(app.groups) && (await isTurnedOffNow(key))) return null;
  return app;
}

/**
 * Whether a use of the App is priced at the own-sign-in rate: the person's own key, or a sign-in through a super admin's own setup. Managed
 * otherwise. It follows how the connection was made ('key' or 'setup'), so a setup put in place or taken away later never changes the price of
 * a connection made before; the App as it is now only for an older connection that recorded nothing.
 */
export const pricedOwn = (app: Pick<ResolvedApp, 'connect' | 'authConfigId'> | null, connectKind?: string | null): boolean =>
  connectKind ? connectKind === 'key' || connectKind === 'setup' : app?.connect === 'key' || (!!app && app.authConfigId !== null);

/** Whether a use of a connection stays out of the monthly and per-person ceilings (decision D4): a connection made with the person's own key. It follows how the connection was made, the App's current kind only for an older connection that recorded none. */
export const capExemptConnection = (app: Pick<ResolvedApp, 'connect'> | null, connectKind?: string | null): boolean => (connectKind ?? app?.connect) === 'key';

/** Names of Apps by key (for showing a use under its name): the cached name, or a super admin's own. Keys that are not listed are missing from the answer. */
export async function namesOf(keys: readonly string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (keys.length === 0) return names;
  const [rows, overrides] = await Promise.all([prisma.providerApp.findMany({ where: { key: { in: [...keys] } }, select: { key: true, name: true } }), readOverrides()]);
  for (const row of rows) names.set(row.key, row.name);
  for (const key of keys) {
    const name = overrides.get(key)?.name;
    if (name) names.set(key, name);
  }
  return names;
}

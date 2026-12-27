import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { APP_KEY } from '@/lib/provider-apps/key';

/**
 * What a super admin changed about the ready-made Apps. The Apps themselves are every App the provider lists (lib/provider-apps), each
 * on and signing in the way the provider says, so nothing has to be set for any of them to work. A super admin MAY change that, never must:
 *   app_settings 'ready-made-apps' = { apps: { [key]: { name?, authConfigId?, enabled? } } }
 * renames an App, turns it off, points it at a sign-in setup of their own, or (with a name) adds one the provider does not list.
 */

const SETTING_KEY = 'ready-made-apps';

export const readyMadeAppSchema = z
  .object({
    name: z.string().trim().min(1).max(255).optional(),
    // null clears a sign-in setup of their own, so the app goes back to the provider's managed one
    authConfigId: z.string().trim().min(1).max(255).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export const readyMadeSettingsSchema = z.object({ apps: z.record(z.string().regex(APP_KEY), readyMadeAppSchema.nullable()) }).strict();

export interface ReadyMadeApp {
  key: string;
  name: string;
  /** A sign-in setup a super admin chose; null means the provider's own managed one, found or made when first needed. */
  authConfigId: string | null;
  enabled: boolean;
}

/** What a super admin saved for one App. A field that is not there is not changed from what the provider's list says. */
export interface AppOverride {
  name?: string;
  authConfigId?: string;
  enabled?: boolean;
}

/** How long what was read stays in memory (a switch made by a super admin reaches every process within this long, and at once in the one that saved it). Not at all while testing. */
let keepMs = process.env.JEST_WORKER_ID ? 0 : 10_000;

/** For tests of how long what was read is kept. */
export function keepOverridesForTests(ms: number): void {
  keepMs = ms;
}
let kept: { at: number; apps: Map<string, AppOverride> } | null = null;

// Bumped by every forget: a read that began before one is out of date when it ends and is not kept
let generation = 0;

/** For tests and for a save: what is kept is read again next time, and a read still under way is not kept. */
export function forgetOverrides(): void {
  generation += 1;
  kept = null;
}

function readOverridesOf(value: unknown): Map<string, AppOverride> {
  const saved = value && typeof value === 'object' && !Array.isArray(value) ? (value as { apps?: unknown }).apps : null;
  const apps = new Map<string, AppOverride>();
  if (saved && typeof saved === 'object') {
    for (const [key, raw] of Object.entries(saved as Record<string, unknown>)) {
      const parsed = readyMadeAppSchema.safeParse(raw);
      if (!parsed.success || !APP_KEY.test(key)) continue;
      const { name, authConfigId, enabled } = parsed.data;
      apps.set(key, { ...(name ? { name } : {}), ...(authConfigId ? { authConfigId } : {}), ...(enabled !== undefined ? { enabled } : {}) });
    }
  }
  return apps;
}

/** Everything a super admin changed, by App key: one small row of settings, kept in memory for a few seconds, never a scan of the list. */
export async function readOverrides(): Promise<Map<string, AppOverride>> {
  if (kept && Date.now() - kept.at < keepMs) return kept.apps;
  const before = generation;
  const row = await prisma.appSetting.findUnique({ where: { key: SETTING_KEY } });
  const apps = readOverridesOf(row?.value);
  // A save (or a forget) while this read was under way: what it read may be older than the save, so it is used once and not kept
  if (before === generation) kept = { at: Date.now(), apps };
  return apps;
}

/**
 * The sign-in setup a super admin saved for this App as it stands now, read inside the caller's transaction: never what this process kept,
 * and a save of the setting waits for the transaction. Null when none is saved.
 *
 * The save's own lock is taken first, shared (a save takes it alone, changeReadyMadeApps): a save under way is waited for, and one that comes
 * after waits for this transaction, even the very first save, when there is no row yet for FOR SHARE to hold. Shared, so connects never wait
 * for each other. Same order as a save (this lock, then the row), so the two never wait on each other in a cycle.
 */
export async function setupNowIn(tx: Prisma.TransactionClient, key: string): Promise<string | null> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('ready-made-apps'))`;
  const rows = await tx.$queryRaw<{ value: unknown }[]>`SELECT "value" FROM "app_settings" WHERE "key" = ${SETTING_KEY} FOR SHARE`;
  return readOverridesOf(rows[0]?.value).get(key)?.authConfigId ?? null;
}

/** Everything a super admin changed, read from the database now (not what this process kept a few seconds ago). */
export async function readOverridesNow(): Promise<Map<string, AppOverride>> {
  return readOverridesOf((await prisma.appSetting.findUnique({ where: { key: SETTING_KEY } }))?.value);
}

/**
 * Whether a super admin has turned the App off, read from the database now and not from what is kept (which is up to a few seconds old in
 * another process). For an App whose use moves money or posts in public: turning it off must stop a connect or a use at once, everywhere.
 */
export async function isTurnedOffNow(key: string): Promise<boolean> {
  const row = await prisma.appSetting.findUnique({ where: { key: SETTING_KEY } });
  return readOverridesOf(row?.value).get(key)?.enabled === false;
}

/**
 * The Apps a super admin changed or added, with their names (from the change, else from the provider's list): [] when none. Not the list
 * of Apps people see (that is the provider's list, in lib/provider-apps): only what is set by hand.
 */
export async function readReadyMadeApps(): Promise<ReadyMadeApp[]> {
  const overrides = await readOverrides();
  if (overrides.size === 0) return [];
  const rows = await prisma.providerApp.findMany({ where: { key: { in: [...overrides.keys()] } }, select: { key: true, name: true } });
  const names = new Map(rows.map((row) => [row.key, row.name]));
  const apps: ReadyMadeApp[] = [];
  for (const [key, override] of overrides) {
    const name = override.name ?? names.get(key);
    // An App that is not on the provider's list needs a name to be listed
    if (!name) continue;
    apps.push({ key, name, authConfigId: override.authConfigId ?? null, enabled: override.enabled ?? true });
  }
  return apps.sort((a, b) => a.name.localeCompare(b.name));
}

/** A super admin's change: each key set, or removed with null (an App then goes back to what the provider's list says). Only the keys it names change, and within a key only the fields it names (null clears one). */
export async function saveReadyMadeApps(change: z.infer<typeof readyMadeSettingsSchema>, userId: string): Promise<ReadyMadeApp[]> {
  await changeReadyMadeApps(change, userId);
  return readReadyMadeApps();
}

/**
 * Only the change: once this answers, it is committed (and the cached read is dropped). Reading the settings back is a separate step
 * (`saveReadyMadeApps`), so a caller that must tell "not saved" from "saved, but the read after it failed" can.
 */
export async function changeReadyMadeApps(change: z.infer<typeof readyMadeSettingsSchema>, userId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('ready-made-apps'))`;
    const row = await tx.appSetting.findUnique({ where: { key: SETTING_KEY } });
    const saved = row?.value && typeof row.value === 'object' && !Array.isArray(row.value) ? ((row.value as { apps?: Record<string, unknown> }).apps ?? {}) : {};
    const apps: Record<string, unknown> = { ...saved };
    for (const [key, app] of Object.entries(change.apps)) {
      if (app === null) {
        delete apps[key];
        continue;
      }
      // A change names only what it changes: the fields it leaves out keep what was saved, and a field sent as null is cleared
      const merged: Record<string, unknown> = { ...(typeof apps[key] === 'object' && apps[key] ? (apps[key] as Record<string, unknown>) : {}), ...app };
      for (const field of Object.keys(merged)) if (merged[field] === null) delete merged[field];
      apps[key] = merged;
    }
    const value = { apps } as Prisma.InputJsonValue;
    await tx.appSetting.upsert({ where: { key: SETTING_KEY }, create: { key: SETTING_KEY, value, updatedById: userId }, update: { value, updatedById: userId } });
  });
  forgetOverrides();
}

export const authConfigFor = async (key: string): Promise<string | null> => {
  const override = (await readOverrides()).get(key);
  return override && override.enabled !== false ? (override.authConfigId ?? null) : null;
};

import { prisma } from '@/lib/db';
import { adapterIsOn, getAdapter } from '@/lib/app-adapter';
import { askKey, availableAsks, hashOf, recordAppAsk } from '@/lib/app-demand';
import { readOverrides, readReadyMadeApps } from '@/lib/app-adapter/settings';
import { namesOf, resolveApp, resolveAppNow, type ResolvedApp } from '@/lib/provider-apps/resolve';
import { cleanName, fullNameKeyOf } from '@/lib/provider-apps/values';

/**
 * "Ask for it": a person asking for an App that needs a one-time setup by a super admin. Counted apart from the names people asked for
 * that are not on the list at all (lib/app-demand.ts), so an App that IS listed never shows up as missing.
 */

/**
 * Whether no one asking for this App needs to wait any more: it no longer needs a setup at all (the list now says it connects another way),
 * or a super admin's setup is in place and the provider says it is on (an id typed wrong tells no one, as when it is saved).
 */
async function setupSettled(app: ResolvedApp | null): Promise<boolean> {
  if (!app) return false;
  if (app.baseConnect !== 'setup') return true;
  if (!app.authConfigId) return false;
  const adapter = getAdapter();
  return adapter?.authConfigIsOn ? await adapter.authConfigIsOn(app.authConfigId).catch(() => false) : false;
}

export type AskForOutcome = { asked: true } | { asked: false; reason: 'not_found' | 'no_setup_needed' };

/** The person's ask for an App that needs setup. Asking again changes nothing (one ask for a person and an App). */
export async function askForSetup(personId: string, key: string): Promise<AskForOutcome> {
  const app = await resolveApp(key);
  if (!app || !app.enabled) return { asked: false, reason: 'not_found' };
  // An App a person can already connect has nothing to ask for
  if (app.connect !== 'setup') return { asked: false, reason: 'no_setup_needed' };
  await prisma.appSetupAsk.createMany({ data: [{ appKey: key, personId }], skipDuplicates: true });
  // The setup may have been saved between the check above and the insert (its "mark everyone ready" ran before this row was there): the App
  // is read again, and one that no longer needs setup has its asks marked ready now, this one included, so no ask is left waiting for good
  // Read from the database now: what this process kept (a few seconds) may be from before that save
  // The same rule as the report: a setup saved by hand counts only once the provider says it is on, else the ask stays waiting
  if (await setupSettled(await resolveAppNow(key))) await markAsksReady(key);
  return { asked: true };
}

export interface MyAsk {
  key: string;
  name: string;
  readyAt: string | null;
}

/** What a person asked for, and when it became ready (the game tells them). */
export async function myAsks(personId: string): Promise<MyAsk[]> {
  const rows = await prisma.appSetupAsk.findMany({ where: { personId }, orderBy: { createdAt: 'desc' }, take: 500 });
  const names = await namesOf([...new Set(rows.map((row) => row.appKey))]);
  return rows.map((row) => ({ key: row.appKey, name: names.get(row.appKey) ?? row.appKey, readyAt: row.readyAt ? row.readyAt.toISOString() : null }));
}

/** The super admin has set the App up: everyone who asked for it is marked ready. Answers how many. */
export async function markAsksReady(key: string, now: Date = new Date()): Promise<number> {
  const done = await prisma.appSetupAsk.updateMany({ where: { appKey: key, readyAt: null }, data: { readyAt: now, notifiedAt: null, claimedAt: null } });
  return done.count;
}

export interface AskedReport {
  /** Apps that need a one-time setup, most asked first. */
  needsSetup: { key: string; name: string; people: number; waiting: number; told: number; setupKind: 'oauth' | 'other'; done: boolean }[];
  /** Names asked for that are not Apps on the list, most asked first (names only). */
  unknown: { name: string; people: number }[];
}

const UNKNOWN_DAYS = 90;
const SHOWN = 100;

export async function askedReport(now: Date = new Date()): Promise<AskedReport> {
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - UNKNOWN_DAYS * 24 * 60 * 60 * 1000);
  // A name that is an App on a list now (its cleaned name or its key, the same rule as the demand page) was asked for before it was there, or
  // while Apps were off: it is no missing App any more, and is left out
  // Apps a super admin added by hand count as there too (only while Apps are on, as everywhere else)
  const there = await availableAsks(adapterIsOn() ? (await readReadyMadeApps()).map((app) => ({ name: app.name, key: app.key, enabled: app.enabled })) : []);
  const [asks, unknown] = await Promise.all([
    prisma.appSetupAsk.groupBy({ by: ['appKey'], _count: { _all: true } }),
    prisma.$queryRaw<{ name: string; people: number }[]>`
      SELECT MIN("name") AS name, COUNT(DISTINCT "person_key")::int AS people FROM "app_asks"
      WHERE "day" >= ${since} AND "name_key" <> ALL(${there.keys}::text[]) AND regexp_replace("name_key", '[^a-z0-9]+', '', 'g') <> ALL(${there.slugs}::text[])
      GROUP BY "name_key" ORDER BY people DESC, MIN("name") ASC LIMIT ${SHOWN}`,
  ]);
  let waiting = await prisma.appSetupAsk.groupBy({ by: ['appKey'], where: { readyAt: null }, _count: { _all: true } });
  const keys = asks.map((row) => row.appKey);
  const [names, rows] = await Promise.all([namesOf(keys), prisma.providerApp.findMany({ where: { key: { in: keys } }, select: { key: true, authSchemes: true } })]);
  const schemes = new Map(rows.map((row) => [row.key, row.authSchemes]));
  const resolved = await Promise.all(keys.map((key) => resolveApp(key)));
  // A setup put in place by hand counts only once the provider says it is on (setupSettled): asked once for each App
  const settledOf = await Promise.all(resolved.map((app) => setupSettled(app)));
  const stuck = waiting.filter((row) => settledOf[keys.indexOf(row.appKey)] === true).map((row) => row.appKey);
  if (stuck.length > 0) {
    const marked = await Promise.all(stuck.map((key) => markAsksReady(key, now).then(() => true, () => false)));
    const cleared = new Set(stuck.filter((_, index) => marked[index]));
    waiting = waiting.filter((row) => !cleared.has(row.appKey));
  }
  const waits = new Map(waiting.map((row) => [row.appKey, row._count._all]));
  // "Told" means the Brick confirmed the note went out (notifiedAt): a claim alone is not
  const toldRows = await prisma.appSetupAsk.groupBy({ by: ['appKey'], where: { notifiedAt: { not: null } }, _count: { _all: true } });
  const told = new Map(toldRows.map((row) => [row.appKey, row._count._all]));
  const needsSetup = asks
    .map((row, index) => ({
      key: row.appKey,
      name: names.get(row.appKey) ?? row.appKey,
      people: row._count._all,
      waiting: waits.get(row.appKey) ?? 0,
      told: told.get(row.appKey) ?? 0,
      // No setup is offered for an App that needs no sign-in
      setupKind: resolved[index]?.baseConnect !== 'none' && (schemes.get(row.appKey) ?? []).includes('OAUTH2') ? ('oauth' as const) : ('other' as const),
      done: settledOf[index] === true,
    }))
    .sort((a, b) => b.people - a.people || a.name.localeCompare(b.name))
    .slice(0, SHOWN);
  return { needsSetup, unknown };
}

export type AskByNameOutcome = { asked: true } | { asked: false; key: string | null } | { asked: false; error: 'not_a_name' };

/**
 * A person asks for an App by a name they typed that they did not find. A name that is a listed App (its cleaned name, any case or accents) is
 * not an ask: the answer says which App, so the game can open it. Anything else is one ask in the names-not-on-the-list counting
 * (lib/app-demand.ts), apart from the asks for Apps that need a setup. The same person asking the same name again changes nothing.
 */
export async function askForAppByName(personId: string, name: string): Promise<AskByNameOutcome> {
  const typed = name.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const key = askKey(typed);
  // Apps share a name key when their first 60 characters match, though their whole names differ (both are shown): the one whose whole name is
  // what was typed is the one meant (all of them are read: however many share the key, the exact one is found). Otherwise the shown one first,
  // then the provider's order, as before
  const candidates = key ? await prisma.providerApp.findMany({ where: { nameKey: key }, select: { key: true, name: true, duplicateOf: true }, orderBy: [{ duplicateOf: { sort: 'asc', nulls: 'first' } }, { providerOrder: 'asc' }] }) : [];
  const whole = fullNameKeyOf(cleanName(typed));
  const row = candidates.find((candidate) => fullNameKeyOf(candidate.name) === whole) ?? candidates[0];
  if (row) {
    // An App shown once for one name: the one that is shown. One a super admin turned off is not offered, so it is asked for like any other missing one.
    const shown = row.duplicateOf ?? row.key;
    if ((await readOverrides()).get(shown)?.enabled !== false) return { asked: false, key: shown };
  }
  const person = hashOf(`person:${personId}`);
  // Asked before, on any day still kept: nothing more is counted
  if (key && (await prisma.appAsk.findFirst({ where: { nameKey: key, personKey: person }, select: { day: true } }))) return { asked: true };
  const outcome = await recordAppAsk({ name, personKey: `person:${personId}` });
  if (outcome.counted) return { asked: true };
  if (outcome.reason === 'not_a_name') return { asked: false, error: 'not_a_name' };
  // Already there (a name on a list that is not the provider's: no App page to open) or the day's limit: nothing to count
  return outcome.reason === 'limit' ? { asked: true } : { asked: false, key: null };
}

const CLAIM_MAX = 5;

/** How long a claim holds an ask for the Brick that took it: past this, with no confirm, another Brick may take it (the note or its answer may have been lost). */
export const CLAIM_LEASE_MS = 10 * 60_000;

/**
 * The Apps this person asked for that are ready and that nobody has told them about yet, each leased in the same statement (a conditional
 * update that returns only the rows it changed), so two Bricks answering at once never both take it. Taken: ready, not confirmed told, and not
 * leased in the last 10 minutes. The Brick says `confirmReadyAsks` once the note really went out; until then the ask stays, and comes back
 * after the lease if the answer was lost. Apps a super admin has since turned off, or that are no longer listed, are left alone. At most 5 at
 * a time, oldest first.
 */
export async function claimReadyAsks(personId: string, now: Date = new Date()): Promise<{ key: string; name: string }[]> {
  const expired = new Date(now.getTime() - CLAIM_LEASE_MS);
  const waiting = await prisma.appSetupAsk.findMany({
    where: { personId, readyAt: { not: null }, notifiedAt: null, OR: [{ claimedAt: null }, { claimedAt: { lt: expired } }] },
    orderBy: [{ readyAt: 'asc' }, { appKey: 'asc' }],
    select: { id: true, appKey: true },
  });
  if (waiting.length === 0) return [];
  const usable: { id: string; appKey: string }[] = [];
  for (const row of waiting) {
    const app = await resolveApp(row.appKey);
    if (app?.enabled) usable.push(row);
    if (usable.length >= CLAIM_MAX) break;
  }
  if (usable.length === 0) return [];
  const claimed = await prisma.$queryRaw<{ app_key: string }[]>`
    UPDATE "app_setup_asks" SET "claimed_at" = ${now}
    WHERE "person_id" = ${personId} AND "ready_at" IS NOT NULL AND "notified_at" IS NULL AND ("claimed_at" IS NULL OR "claimed_at" < ${expired}) AND "id" = ANY(${usable.map((row) => row.id)}::text[])
    RETURNING "app_key"`;
  const names = await namesOf(claimed.map((row) => row.app_key));
  const order = new Map(usable.map((row, index) => [row.appKey, index]));
  return claimed
    .map((row) => ({ key: row.app_key, name: names.get(row.app_key) ?? row.app_key }))
    .sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0));
}

const cleanKeys = (keys: readonly string[]) => keys.filter((key) => typeof key === 'string' && key.length > 0 && key.length <= 60).slice(0, 50);

/** The note really went out: these Apps of this person (and no one else's) that were claimed are told for good. Answers how many. */
export async function confirmReadyAsks(personId: string, keys: readonly string[], now: Date = new Date()): Promise<number> {
  const clean = cleanKeys(keys);
  if (clean.length === 0) return 0;
  return (await prisma.appSetupAsk.updateMany({ where: { personId, appKey: { in: clean }, readyAt: { not: null }, claimedAt: { not: null }, notifiedAt: null }, data: { notifiedAt: now } })).count;
}

/** A note that did not get out: these Apps of this person (and no one else's) can be taken again at once. */
export async function releaseReadyAsks(personId: string, keys: readonly string[]): Promise<number> {
  const clean = cleanKeys(keys);
  if (clean.length === 0) return 0;
  return (await prisma.appSetupAsk.updateMany({ where: { personId, appKey: { in: clean }, readyAt: { not: null }, notifiedAt: null }, data: { claimedAt: null } })).count;
}

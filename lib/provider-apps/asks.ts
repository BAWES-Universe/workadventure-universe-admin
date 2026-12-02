import { prisma } from '@/lib/db';
import { askKey, hashOf, recordAppAsk } from '@/lib/app-demand';
import { readOverrides } from '@/lib/app-adapter/settings';
import { namesOf, resolveApp } from '@/lib/provider-apps/resolve';

/**
 * "Ask for it": a person asking for an App that needs a one-time setup by a super admin. Counted apart from the names people asked for
 * that are not on the list at all (lib/app-demand.ts), so an App that IS listed never shows up as missing.
 */

export type AskForOutcome = { asked: true } | { asked: false; reason: 'not_found' | 'no_setup_needed' };

/** The person's ask for an App that needs setup. Asking again changes nothing (one ask for a person and an App). */
export async function askForSetup(personId: string, key: string): Promise<AskForOutcome> {
  const app = await resolveApp(key);
  if (!app || !app.enabled) return { asked: false, reason: 'not_found' };
  // An App a person can already connect has nothing to ask for
  if (app.connect !== 'setup') return { asked: false, reason: 'no_setup_needed' };
  await prisma.appSetupAsk.createMany({ data: [{ appKey: key, personId }], skipDuplicates: true });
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
  const done = await prisma.appSetupAsk.updateMany({ where: { appKey: key, readyAt: null }, data: { readyAt: now } });
  return done.count;
}

export interface AskedReport {
  /** Apps that need a one-time setup, most asked first. */
  needsSetup: { key: string; name: string; people: number; waiting: number; setupKind: 'oauth' | 'other'; done: boolean }[];
  /** Names asked for that are not Apps on the list, most asked first (names only). */
  unknown: { name: string; people: number }[];
}

const UNKNOWN_DAYS = 90;
const SHOWN = 100;

export async function askedReport(now: Date = new Date()): Promise<AskedReport> {
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - UNKNOWN_DAYS * 24 * 60 * 60 * 1000);
  const [asks, unknown] = await Promise.all([
    prisma.appSetupAsk.groupBy({ by: ['appKey'], _count: { _all: true } }),
    prisma.$queryRaw<{ name: string; people: number }[]>`
      SELECT MIN("name") AS name, COUNT(DISTINCT "person_key")::int AS people FROM "app_asks" WHERE "day" >= ${since}
      GROUP BY "name_key" ORDER BY people DESC, MIN("name") ASC LIMIT ${SHOWN}`,
  ]);
  const waiting = await prisma.appSetupAsk.groupBy({ by: ['appKey'], where: { readyAt: null }, _count: { _all: true } });
  const waits = new Map(waiting.map((row) => [row.appKey, row._count._all]));
  const keys = asks.map((row) => row.appKey);
  const [names, rows] = await Promise.all([namesOf(keys), prisma.providerApp.findMany({ where: { key: { in: keys } }, select: { key: true, authSchemes: true } })]);
  const schemes = new Map(rows.map((row) => [row.key, row.authSchemes]));
  const resolved = await Promise.all(keys.map((key) => resolveApp(key)));
  const needsSetup = asks
    .map((row, index) => ({
      key: row.appKey,
      name: names.get(row.appKey) ?? row.appKey,
      people: row._count._all,
      waiting: waits.get(row.appKey) ?? 0,
      setupKind: (schemes.get(row.appKey) ?? []).includes('OAUTH2') ? ('oauth' as const) : ('other' as const),
      done: resolved[index]?.authConfigId != null,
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
  const key = askKey(name.normalize('NFKC').replace(/\s+/g, ' ').trim());
  const row = key ? await prisma.providerApp.findFirst({ where: { nameKey: key }, select: { key: true, duplicateOf: true }, orderBy: [{ duplicateOf: { sort: 'asc', nulls: 'first' } }, { providerOrder: 'asc' }] }) : null;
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

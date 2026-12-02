import { prisma } from '@/lib/db';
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

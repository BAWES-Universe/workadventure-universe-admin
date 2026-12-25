import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { tellPerson, withdrawTellings, type TellButton } from '@/lib/brick-tell';
import { readStops, type Stop, type StopKey } from '@/lib/stops';

/**
 * A super admin's own Brick tells them when something stops by itself, and again when it is working. Looked at whenever the bot
 * server asks what is to be said, which is also what makes a stop try to come back while nobody is using the thing that stopped.
 */

const TOLD_KEY = 'stops-told';
/** A stop that lifted and has done nothing since is called working after this long. */
const QUIET_IS_WORKING_MS = 24 * 60 * 60_000;

interface Told {
  since: string;
  /** The reason that was told. A retry that fails the same way is not told again; another reason is. */
  why: string;
  /** Lifted by a person or by a check that proved it: nothing more to wait for. */
  byHand: boolean;
}

const BACK: Record<StopKey, string> = {
  instant: 'Instant Apps are working again.',
  'code-jobs': 'Code jobs are working again.',
  'computer-route': 'Computer work is going again.',
  apps: 'Apps are working again.',
  computers: 'Brick computers are working again.',
};

async function superAdminIds(): Promise<string[]> {
  const emails = (process.env.SUPER_ADMINS ?? '').split(',').map((email) => email.trim()).filter(Boolean);
  if (emails.length === 0) return [];
  const users = await prisma.user.findMany({ where: { email: { in: emails, mode: 'insensitive' } }, select: { id: true } });
  return users.map((user) => user.id);
}

/** What the Brick says about a stop, with the one button to its fix. */
export function stopWords(stop: Stop): { text: string; buttons: TellButton[] } {
  const next = stop.action === 'start-again' ? stop.after : stop.action === 'try-again' ? `${stop.after} I’ll tell you when it’s working.` : stop.after;
  const fix = stop.action === 'start-again' ? '' : ` ${stop.fix}`;
  const buttons: TellButton[] = [];
  // Short in chat, so the two buttons sit side by side as pictured
  if (stop.link?.href.startsWith('https://')) buttons.push({ label: 'Open account page', href: stop.link.href });
  buttons.push({ label: stop.action === 'try-again' ? 'Try again now' : stop.action === 'start-again' ? 'Start again' : 'See what stopped', href: '#status' });
  // As pictured: who has met it so far. The computer route's cause already counts them.
  const noticed = stop.key === 'computer-route' || stop.people < 1 ? '' : ` ${stop.people === 1 ? '1 person' : `${stop.people} people`} noticed.`;
  return { text: `${stop.title}. ${stop.cause}${noticed}${fix} ${next}`, buttons };
}

const tellingKey = (key: StopKey, told: { since: string; why: string }): string => `stop:${key}:${told.why}:${told.since}`;

async function readTold(): Promise<Partial<Record<StopKey, Told>>> {
  const row = await prisma.appSetting.findUnique({ where: { key: TOLD_KEY } });
  return row?.value && typeof row.value === 'object' && !Array.isArray(row.value) ? (row.value as unknown as Partial<Record<StopKey, Told>>) : {};
}

/** Whether what is no longer stopped has shown it works. An empty balance can lift and stop again at the next run: one that worked says so. */
async function working(key: StopKey, told: Told, now: Date): Promise<boolean> {
  if (told.byHand || (key !== 'instant' && key !== 'code-jobs')) return true;
  const state = await prisma.appSetting.findUnique({ where: { key: key === 'instant' ? 'instant-state' : 'code-job-state' } });
  const value = (state?.value ?? {}) as { resumedAt?: unknown };
  const resumedAt = typeof value.resumedAt === 'string' ? new Date(value.resumedAt) : null;
  if (!resumedAt) return true;
  if (now.getTime() - resumedAt.getTime() >= QUIET_IS_WORKING_MS) return true;
  const worked = key === 'instant' ? await prisma.instantRun.count({ where: { state: 'succeeded', finishedAt: { gte: resumedAt } } }) : await prisma.codeJob.count({ where: { state: 'succeeded', finishedAt: { gte: resumedAt } } });
  return worked > 0;
}

export async function announceStops(now: Date = new Date()): Promise<void> {
  const admins = await superAdminIds();
  if (admins.length === 0) return;
  const stops = await readStops(now);
  const told = await readTold();
  const next: Partial<Record<StopKey, Told>> = { ...told };
  let changed = false;

  for (const stop of stops) {
    const was = told[stop.key];
    if (was && was.why === stop.why) continue;
    // What was said before and not yet delivered is out of date
    if (was) await withdrawTellings([tellingKey(stop.key, was)]);
    const said = { since: stop.since ?? now.toISOString(), why: stop.why };
    const { text, buttons } = stopWords(stop);
    for (const userId of admins) await tellPerson({ userId, key: tellingKey(stop.key, said), text, card: { buttons } });
    // A price stop comes back only after the prices were read and none is higher, so it needs no proof after that
    next[stop.key] = { ...said, byHand: stop.action === 'start-again' || stop.why === 'price_drift' || stop.why === 'price_over_top' };
    changed = true;
  }

  for (const key of Object.keys(told) as StopKey[]) {
    const was = told[key];
    if (!was || stops.some((stop) => stop.key === key) || !(await working(key, was, now))) continue;
    await withdrawTellings([tellingKey(key, was)]);
    for (const userId of admins) await tellPerson({ userId, key: `back:${key}:${was.since}`, text: BACK[key], expiresAt: new Date(now.getTime() + QUIET_IS_WORKING_MS) });
    delete next[key];
    changed = true;
  }

  if (!changed) return;
  const value = next as unknown as Prisma.InputJsonValue;
  await prisma.appSetting.upsert({ where: { key: TOLD_KEY }, create: { key: TOLD_KEY, value }, update: { value } });
}

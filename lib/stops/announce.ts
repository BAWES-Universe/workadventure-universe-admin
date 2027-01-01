import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { LANGUAGE_KEY } from '@/lib/user-preferences';
import { tellPerson, withdrawTellings, type TellButton } from '@/lib/brick-tell';
import { instantPauseNow } from '@/lib/instant/recover';
import { localizeStop, readStops, type Stop, type StopKey } from '@/lib/stops';

/**
 * A super admin's own Brick tells them when something stops by itself, and again when it is working. Looked at whenever the bot
 * server asks what is to be said, which is also what makes a stop try to come back while nobody is using the thing that stopped.
 */

const TOLD_KEY = 'stops-told';
interface Told {
  since: string;
  /** The reason that was told. A retry that fails the same way is not told again; another reason is. */
  why: string;
  /** Lifted by a person or by a check that proved it: nothing more to wait for. */
  byHand: boolean;
  /** For a stop with no time of its own lifting (computer work): when it was first seen gone. */
  clearedAt?: string;
}

const BACK: Record<StopKey, string> = {
  instant: 'Instant Apps are working again.',
  'instant-price': 'The App action that was resting is offered again.',
  'code-jobs': 'Code jobs are working again.',
  'computer-route': 'Computer work is going again.',
  apps: 'Apps are working again.',
  computers: 'Brick computers are working again.',
};

const BACK_AR: Record<StopKey, string> = {
  instant: 'عادت التطبيقات الفورية للعمل.',
  'instant-price': 'عادت العملية التي كانت متوقفة في التطبيقات.',
  'code-jobs': 'عادت مهام البرمجة للعمل.',
  'computer-route': 'استؤنف العمل على الكمبيوتر.',
  apps: 'عادت التطبيقات للعمل.',
  computers: 'عادت أجهزة كمبيوتر Brick للعمل.',
};

async function superAdmins() {
  const emails = (process.env.SUPER_ADMINS ?? '').split(',').map((email) => email.trim()).filter(Boolean);
  if (emails.length === 0) return [];
  const users = await prisma.user.findMany({
    where: { email: { in: emails, mode: 'insensitive' } },
    select: { id: true, preferences: { where: { key: LANGUAGE_KEY }, select: { value: true } } },
  });
  return users.map(({ id, preferences }) => ({ userId: id, ar: /^ar(-|$)/i.test(String(preferences[0]?.value)) }));
}

/** What the Brick says about a stop, with the one button to its fix. */
export function stopWords(stop: Stop, ar = false): { text: string; buttons: TellButton[] } {
  const promise = ar ? 'سأخبرك عندما يعود للعمل.' : 'I’ll tell you when it’s working.';
  const next = stop.action === 'try-again' ? `${stop.after} ${promise}` : stop.after;
  const fix = stop.action === 'start-again' ? '' : ` ${stop.fix}`;
  const buttons: TellButton[] = [];
  // Short in chat, so the two buttons sit side by side as pictured
  if (stop.link?.href.startsWith('https://')) buttons.push({ label: ar ? 'افتح صفحة الحساب' : 'Open account page', href: stop.link.href });
  const action = stop.action === 'try-again' ? (ar ? 'حاول مجددًا الآن' : 'Try again now')
    : stop.action === 'start-again' ? (ar ? 'أعِد التشغيل' : 'Start again') : (ar ? 'اعرض ما توقف' : 'See what stopped');
  buttons.push({ label: action, href: '#status' });
  // As pictured: who has met it so far. The computer route's cause already counts them.
  const noticed = stop.key === 'computer-route' || stop.people < 1 ? '' : ar ? ` عدد المتأثرين: ${stop.people}.` : ` ${stop.people === 1 ? '1 person' : `${stop.people} people`} noticed.`;
  return { text: `${stop.title}. ${stop.cause}${noticed}${fix} ${next}`, buttons };
}

const tellingKey = (key: StopKey, told: { since: string; why: string }): string => `stop:${key}:${told.why}:${told.since}`;

async function readTold(): Promise<Partial<Record<StopKey, Told>>> {
  const row = await prisma.appSetting.findUnique({ where: { key: TOLD_KEY } });
  return row?.value && typeof row.value === 'object' && !Array.isArray(row.value) ? (row.value as unknown as Partial<Record<StopKey, Told>>) : {};
}

// An idle period is not evidence that automatic recovery worked.
async function working(key: StopKey, told: Told): Promise<boolean> {
  if (told.byHand) return true;
  // It is offered again only once its price has been read and found covered: that read is the proof
  if (key === 'instant-price') return true;
  if (key === 'computer-route') {
    if (!told.clearedAt) return false;
    // An arrival row says only that a call reached the relay. A job that made such a call since and then finished is the proof
    const cleared = new Date(told.clearedAt);
    return !!(await prisma.computerJob.findFirst({
      where: { status: 'done', endedAt: { gte: cleared }, faults: { some: { kind: 'answered', source: 'universe-ai', at: { gte: cleared } } } },
      select: { id: true },
    }));
  }
  if (key !== 'instant' && key !== 'code-jobs') return false;
  const state = await prisma.appSetting.findUnique({ where: { key: key === 'instant' ? 'instant-state' : 'code-job-state' } });
  const value = (state?.value ?? {}) as { resumedAt?: unknown };
  const resumedAt = typeof value.resumedAt === 'string' ? new Date(value.resumedAt) : null;
  if (!resumedAt || !Number.isFinite(resumedAt.getTime())) return false;
  const worked = key === 'instant' ? await prisma.instantRun.count({ where: { state: 'succeeded', finishedAt: { gte: resumedAt } } }) : await prisma.codeJob.count({ where: { state: 'succeeded', finishedAt: { gte: resumedAt } } });
  return worked > 0;
}

/** One at a time: two bot servers asking together would each say a stop that has no time of its own. */
export async function announceStops(now: Date = new Date()): Promise<void> {
  // A stop whose wait is over is tried again before the lock is taken: a slow price read must not outlast the transaction
  await instantPauseNow(now).catch((error) => console.error('[Stops] Could not try to come back:', error instanceof Error ? error.message : 'unknown'));
  await prisma.$transaction(
    async (tx) => {
      const [lock] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('stops:announce')) AS locked`;
      // Someone else is at it: what they keep is read by the next ask
      if (lock?.locked) await announce(now, tx);
    },
    { timeout: 30_000 },
  );
}

/** The notices and what was told are written together, so one is never kept without the other. */
async function announce(now: Date, tx: Prisma.TransactionClient): Promise<void> {
  const admins = await superAdmins();
  if (admins.length === 0) return;
  const stops = await readStops(now);
  const told = await readTold();
  const next: Partial<Record<StopKey, Told>> = { ...told };
  let changed = false;

  for (const stop of stops) {
    const was = told[stop.key];
    if (was && was.why === stop.why) {
      if (was.clearedAt) {
        next[stop.key] = { since: was.since, why: was.why, byHand: was.byHand };
        changed = true;
      }
      continue;
    }
    // What was said before and not yet delivered is out of date
    if (was) await withdrawTellings([tellingKey(stop.key, was)], tx);
    const said = { since: stop.since ?? now.toISOString(), why: stop.why };
    await tx.brickTelling.updateMany({
      where: { key: { startsWith: `back:${stop.key}:` }, saidAt: null, failedWhy: null },
      data: { failedWhy: 'stale' },
    });
    for (const { userId, ar } of admins) {
      const { text, buttons } = stopWords(localizeStop(stop, ar), ar);
      const key = tellingKey(stop.key, said);
      // A stop can go back to what it was (one more action rests, then proves itself). What was taken back before it was said is to be
      // said after all, as the same notice; what was said already is not said twice
      await tx.brickTelling.updateMany({ where: { userId, key, saidAt: null, failedWhy: 'stale' }, data: { failedWhy: null, text, card: { buttons: buttons.slice(0, 2) } as unknown as Prisma.InputJsonValue } });
      await tellPerson({ userId, key, text, card: { buttons } }, tx);
    }
    // A price stop comes back only after the prices were read and none is higher, so it needs no proof after that
    next[stop.key] = { ...said, byHand: stop.action === 'start-again' || stop.why === 'price_drift' || stop.why === 'price_over_top' };
    changed = true;
  }

  for (const key of Object.keys(told) as StopKey[]) {
    let was = told[key];
    if (!Object.hasOwn(BACK, key) || !was || stops.some((stop) => stop.key === key)) continue;
    // Only the check had failed, and it reads again: take back what was not said. That is no proof the thing itself worked, so nothing says it did
    if (was.why === 'unreadable') {
      await withdrawTellings([tellingKey(key, was)], tx);
      delete next[key];
      changed = true;
      continue;
    }
    if (key === 'computer-route' && !was.clearedAt) {
      was = { ...was, clearedAt: now.toISOString() };
      next[key] = was;
      changed = true;
    }
    if (!(await working(key, was))) continue;
    await withdrawTellings([tellingKey(key, was)], tx);
    for (const { userId, ar } of admins) await tellPerson({ userId, key: `back:${key}:${was.since}`, text: (ar ? BACK_AR : BACK)[key] }, tx);
    delete next[key];
    changed = true;
  }

  if (!changed) return;
  const value = next as unknown as Prisma.InputJsonValue;
  await tx.appSetting.upsert({ where: { key: TOLD_KEY }, create: { key: TOLD_KEY, value }, update: { value } });
}

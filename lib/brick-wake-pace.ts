import { prisma } from '@/lib/db';
import { getBrickLimits, getUniverseAiReplyLimits } from '@/lib/bot-limits';
import { paidByUniverse } from '@/lib/brick-items';
import { hasHours, readCadence, runsInHours } from '@/lib/brick-item-time';
import { repliesPerWindowFor } from '@/lib/credit-replies';
import { runningExtra } from '@/lib/meter-grants';

/**
 * How often a watch on an App looks (approved 26 Dec 2026): the Brick picks the fastest pace the person has room for and says
 * what it uses; the person can pick another. A pace is the fewest minutes between two looks, 0 for as things come.
 */

export const PACES = [0, 60, 120, 1440] as const;
export type Pace = (typeof PACES)[number];
export const isPace = (value: unknown): value is Pace => (PACES as readonly unknown[]).includes(value);

/** What one look is counted as, when room is worked out. */
export const LOOK_REPLIES = 3;

/** What a pace takes of the person's usage, as a screen says it. */
export type PaceUse = 'more_than_tasks' | 'very_little' | 'a_little' | 'quarter' | 'half' | 'most' | 'each_time' | 'own_key' | 'no_limit' | 'none';

export type Room =
  | { kind: 'own_key' }
  | { kind: 'no_limit' }
  | { kind: 'none' }
  /** Replies a day: the person's own, and what of the share goals and tasks may use is still free. */
  | { kind: 'share'; daily: number; free: number };

export interface Volume {
  /** How many things arrive a day, going by the last week; null when that isn't known. */
  perDay: number | null;
  /** An App that can't tell us: every look is a run, whether or not anything came. */
  scheduled: boolean;
  /** The most runs a day. */
  cap: number;
  /** The fewest minutes between two runs: an App that can't tell us is never looked at more often. */
  shortestRepeat?: number;
}

/** The most looks in a day at a pace. */
export function looksADay(pace: Pace, volume: Volume): number {
  const most = pace === 0 ? volume.cap : Math.min(volume.cap, Math.floor(1440 / pace));
  return volume.scheduled || volume.perDay === null ? most : Math.min(most, Math.ceil(volume.perDay));
}

export function useOf(pace: Pace, room: Room, volume: Volume): PaceUse {
  if (room.kind !== 'share') return room.kind;
  // Nothing says how much arrives: each arrival is one look, and no share of a day can honestly be named
  if (!volume.scheduled && volume.perDay === null) return 'each_time';
  const replies = looksADay(pace, volume) * LOOK_REPLIES;
  if (replies > room.free) return 'more_than_tasks';
  const part = replies / room.daily;
  if (part < 0.15) return pace >= 1440 ? 'very_little' : 'a_little';
  if (part < 0.35) return 'quarter';
  if (part < 0.65) return 'half';
  return 'most';
}

/** The paces an App can be looked at, each with what it takes, and the one the Brick picks. */
export function pickPace(room: Room, volume: Volume): { pace: Pace; paces: { pace: Pace; use: PaceUse }[] } {
  const paces = PACES.filter((pace) => !(volume.scheduled && (pace === 0 || pace < (volume.shortestRepeat ?? 0)))).map((pace) => ({ pace, use: useOf(pace, room, volume) }));
  // None is left when the shortest wait is over a day: the slowest is named, and setting it up says why not
  const fits = paces.find((one) => one.use !== 'more_than_tasks');
  return { pace: fits ? fits.pace : 1440, paces };
}

const DAY = 24 * 60 * 60 * 1000;

/** Runs a day the person's other goals, tasks and watches take, on Universe AI. A watch is counted by what it really did. */
async function otherRunsADay(ownerId: string, now: Date, exceptItemId: string): Promise<number> {
  const items = await prisma.brickItem.findMany({
    where: { ownerId, state: 'on', kind: { not: 'reminder' }, id: { not: exceptItemId } },
    select: { id: true, cadence: true, createdAt: true, bot: { select: { aiProviderRef: true, ownerId: true, aiModel: true, enabled: true, deletedAt: true } }, wake: { select: { event: true, days: true } } },
  });
  const paid = new Map<string, boolean>();
  let runs = 0;
  for (const item of items) {
    if (!item.bot.enabled || item.bot.deletedAt) continue;
    // Who pays depends on the key and on the model asked of it
    const payer = `${item.bot.aiProviderRef ?? ''}\n${item.bot.aiModel ?? ''}`;
    if (!paid.has(payer)) paid.set(payer, await paidByUniverse(prisma, item.bot));
    if (!paid.get(payer)) continue;
    if (item.wake?.event) {
      const since = new Date(now.getTime() - 7 * DAY);
      const done = await prisma.brickItemRun.count({ where: { itemId: item.id, itemReminder: false, claimedAt: { gt: since } } });
      const days = Math.min(7, Math.max(1, (now.getTime() - item.createdAt.getTime()) / DAY));
      runs += done === 0 ? 1 : done / days;
      continue;
    }
    const cadence = readCadence(item.cadence);
    if (cadence?.type === 'daily') runs += cadence.days.length / 7;
    else if (cadence?.type === 'every') {
      // Only inside its hours, and a watch on a timer only on the days it was given
      const perDay = hasHours(cadence) ? runsInHours(cadence) : 1440 / cadence.minutes;
      runs += item.wake?.days.length ? (perDay * item.wake.days.length) / 7 : perDay;
    }
  }
  return runs;
}

/** The room a person has for one more watch on this Brick, in replies a day. */
export async function watchRoom(ownerId: string, botId: string, now: Date = new Date(), exceptItemId = ''): Promise<Room> {
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { aiProviderRef: true, ownerId: true, aiModel: true } });
  if (!bot || !(await paidByUniverse(prisma, bot))) return { kind: 'own_key' };
  const [{ signedIn, windowHours }, { goalsShare }, extra] = await Promise.all([getUniverseAiReplyLimits(), getBrickLimits(), runningExtra(ownerId, now, prisma)]);
  if (extra?.noLimit) return { kind: 'no_limit' };
  const total = (await repliesPerWindowFor(ownerId, signedIn, now, prisma)) * (extra?.multiplier ?? 1);
  if (total <= 0) return { kind: 'none' };
  const windows = 24 / windowHours;
  const share = Math.max(1, Math.floor((total * goalsShare) / 100)) * windows;
  const others = (await otherRunsADay(ownerId, now, exceptItemId)) * LOOK_REPLIES;
  return { kind: 'share', daily: total * windows, free: Math.max(0, share - others) };
}

import { prisma } from '@/lib/db';
import { createItem, type ItemView, type Refused } from '@/lib/brick-items';
import { ownerAskingThrough } from '@/lib/brick-make';
import { readNotes, type NightNote } from '@/lib/overnight-notes';
import { factHash } from '@/lib/shared-facts';

/**
 * "Go over our chats at night" (universe-ux #135): the owner asks their Brick, in their own chat with it, and says yes. It is one
 * item of kind `dream` per Brick, run by the same runner and paid the same way as their goals and tasks (their own key, or the
 * share goals and tasks may use). It reads only their chats with that Brick, leaves at most five short notes on its page and
 * sends nothing. "Stop" (in chat or on the page) takes it away.
 */

export const NIGHT_WORDS = 'Go over our chats at night';
const NIGHT_TIME = '03:00';

export interface Overnight {
  on: boolean;
  /** The notes of the last night that left any. */
  notes: NightNote[];
  /** When those were left, ISO; null when there are none. */
  notesAt: string | null;
}

async function onItem(ownerId: string, botId: string) {
  return prisma.brickItem.findFirst({ where: { ownerId, botId, kind: 'dream', state: 'on' }, select: { id: true } });
}

export async function overnightOf(ownerId: string, botId: string): Promise<Overnight> {
  const [item, runs, declined] = await Promise.all([
    onItem(ownerId, botId),
    prisma.brickItemRun.findMany({ where: { item: { ownerId, botId, kind: 'dream' }, state: 'done' }, orderBy: { claimedAt: 'desc' }, take: 30, select: { notes: true, finishedAt: true } }),
    prisma.ownerFact.findMany({ where: { ownerId, state: 'declined' }, select: { textHash: true } }),
  ]);
  // What they forgot or said "Not now" to is not offered again from a night's notes either
  const no = new Set(declined.map((row) => row.textHash));
  const last = runs
    .map((run) => ({ notes: readNotes(run.notes).filter((note) => !note.fact || !no.has(factHash(note.fact))), at: run.finishedAt }))
    .find((run) => run.notes.length > 0);
  return { on: !!item, notes: last?.notes ?? [], notesAt: last?.at?.toISOString() ?? null };
}

/** True when it was on. */
export async function stopOvernight(ownerId: string, botId: string): Promise<boolean> {
  const { count } = await prisma.brickItem.updateMany({
    where: { ownerId, botId, kind: 'dream', state: { in: ['on', 'paused'] } },
    data: { state: 'deleted', nextDueAt: null, heldSince: null, revision: { increment: 1 } },
  });
  return count > 0;
}

/** The owner's "yes, start" through their Brick. Asked twice, the one already on stays. */
export async function startOvernight(viaBrickId: string, userId: string, timeZone?: string | null): Promise<{ ok: true; item: ItemView } | Refused> {
  return createItem(viaBrickId, {
    userId,
    kind: 'dream',
    words: NIGHT_WORDS,
    cadence: { type: 'daily', time: NIGHT_TIME, days: [0, 1, 2, 3, 4, 5, 6] },
    ...(timeZone ? { timeZone } : {}),
  });
}

/** For the bot server: null for anyone but the owner of Brick `viaBrickId`. */
export async function overnightThroughBrick(viaBrickId: string, userId: string): Promise<{ on: boolean; ownerId: string } | null> {
  const ownerId = await ownerAskingThrough(viaBrickId, userId);
  return ownerId ? { on: !!(await onItem(ownerId, viaBrickId)), ownerId } : null;
}

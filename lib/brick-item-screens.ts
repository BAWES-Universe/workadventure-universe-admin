import { prisma } from '@/lib/db';
import { ownsBrick } from '@/lib/brick';
import { changeItem, itemActionSchema, readItem, viewOf, wakeViewOf, type ItemKind, type ItemView, type Refused, type RunNowInfo } from '@/lib/brick-items';
import type { z } from 'zod';

/**
 * What the game's own screens read about goals and tasks (game #2002): the "Goals and tasks" group on a Brick's page, the one row on the
 * Bricks page that lists them across all Bricks, and "Everything Brick did". All of it is for the signed-in owner, over their session:
 * only their own, a super admin gets their own like anyone, and a Brick that waits deleted is not one of them.
 *
 * Nothing here holds what was said in a chat. A run is a line ("Reminded", "It dropped to 92") and when it ran; the game links to the
 * Brick's chat for the rest.
 */

/** Which part of the Brick's page a row sits in: "In progress" (goals), "Scheduled" (reminders, briefings, watches) or "Done". */
export type ItemGroup = 'progress' | 'scheduled' | 'done';

export interface ScreenItem extends ItemView {
  brickName: string;
  group: ItemGroup;
  /** Its Brick has a computer now, so the owner can be asked whether this goal or task may use it. */
  computerAvailable: boolean;
  /** While a goal waits for its owner's answer: what it found when it asked, as said in their chat. Null until the question went out. */
  asked: string | null;
  /** Which question is open: the run that asks it, as its chat message names it. An answer sends it back. Null when none is open. */
  askRun: string | null;
  /** The checks a goal set for itself, nested under it so a person sees one goal, not its machinery. */
  checks: ItemView[];
}

const groupOf = (item: ItemView): ItemGroup => (item.state === 'done' ? 'done' : item.kind === 'goal' ? 'progress' : 'scheduled');

/**
 * The owner's goals and tasks that are still wanted, on one Brick or across all of theirs, each with its Brick's name. A goal's own
 * checks are nested under it. Items of a Brick that waits deleted are left out until Undo. The soonest due first within a group.
 */
export async function itemsForScreen(ownerId: string, brickId?: string): Promise<ScreenItem[]> {
  const rows = await prisma.brickItem.findMany({
    where: { ownerId, ...(brickId ? { botId: brickId } : {}), state: { not: 'deleted' }, bot: { roomId: null, deletedAt: null } },
    include: { bot: { select: { name: true, computer: { select: { enabled: true } } } }, wake: true },
    orderBy: [{ nextDueAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }, { id: 'asc' }],
  });
  const views = rows.map((row) => ({ view: viewOf(row), brickName: row.bot.name, computerAvailable: !!row.bot.computer?.enabled }));
  const askedBy = await askedOf(rows);
  const askRuns = new Map(rows.map((row) => [row.id, row.askKind ? row.askRunId : null]));
  const checks = new Map<string, ItemView[]>();
  for (const { view } of views) if (view.parentId) checks.set(view.parentId, [...(checks.get(view.parentId) ?? []), view]);
  return views
    .filter(({ view }) => !view.parentId)
    .map(({ view, brickName, computerAvailable }) => ({ ...view, brickName, computerAvailable, group: groupOf(view), asked: askedBy.get(view.id) ?? null, askRun: askRuns.get(view.id) ?? null, checks: checks.get(view.id) ?? [] }));
}

/** What each open question found, by item: the result of the run that asked it, once the question is out (`askToldAt`). */
async function askedOf(rows: { id: string; askKind: string | null; askRunId: string | null; askToldAt: Date | null }[]): Promise<Map<string, string>> {
  const open = rows.flatMap((row) => (row.askKind && row.askRunId && row.askToldAt ? [{ id: row.id, runId: row.askRunId }] : []));
  if (open.length === 0) return new Map();
  const runs = await prisma.brickItemRun.findMany({ where: { id: { in: open.map((one) => one.runId) } }, select: { id: true, result: true } });
  const said = new Map(runs.map((run) => [run.id, run.result]));
  return new Map(open.flatMap((one) => { const result = said.get(one.runId); return result ? [[one.id, result] as const] : []; }));
}

/** One run as "Everything Brick did" lists it. */
export interface DidRun {
  runId: string;
  itemId: string;
  brickId: string;
  /** What the item asked for, in the person's words, so a row reads on its own. */
  words: string;
  kind: ItemKind;
  /** When it was due, and when it came to an end (empty while it runs). */
  dueAt: string;
  finishedAt: string | null;
  state: 'claimed' | 'done' | 'failed' | 'dropped';
  /** quiet (nothing to say), spoke (it said something), waiting (it needed something), or empty. */
  outcome: 'quiet' | 'spoke' | 'waiting' | null;
  /** The result in a line, or why it failed. */
  result: string | null;
  /** What the run's message was, in a few words; empty when it sent none or gave none, and for runs from before this was kept. */
  headline: string | null;
  error: string | null;
  late: boolean;
  fresh: boolean;
  /** It waited while the owner had control of the computer. Said only when it did. */
  waitedComputer?: true;
  /** The message this run sent in the Brick's chat, or the one that told the person it failed, so the run can be shown there. */
  eventId: string | null;
  /** The person was told in their chat that this run failed. */
  told: boolean;
  /** Run now: an extra run the owner asked for, not one the clock set off. Its `dueAt` is when they asked. */
  manual: boolean;
}

const PAGE = 50;

/** Where the last page ended: the claim time and the run's id, the same two the list is ordered by, so runs claimed in the same moment are never skipped. */
export function readDidCursor(value: string): { at: Date; id: string } | null {
  const [time, id, ...rest] = value.split('|');
  const at = new Date(time ?? '');
  return rest.length || !id || Number.isNaN(at.getTime()) ? null : { at, id };
}

/**
 * Everything one Brick did for its owner by itself, newest first, failed runs and quiet checks included: nothing it did on its own is
 * hidden. `before` (the cursor from the last page) asks for the next page; `next` is the cursor for it, or null at the end.
 */
export async function didByBrick(ownerId: string, brickId: string, before?: { at: Date; id: string }, itemId?: string): Promise<{ runs: DidRun[]; next: string | null }> {
  const rows = await prisma.brickItemRun.findMany({
    where: {
      item: { ownerId, botId: brickId },
      ...(itemId ? { itemId } : {}),
      // A run that was asked for and has not been handed to the bot server yet has not started: it is not something Brick did
      state: { not: 'queued' },
      ...(before ? { OR: [{ claimedAt: { lt: before.at } }, { claimedAt: before.at, id: { lt: before.id } }] } : {}),
    },
    orderBy: [{ claimedAt: 'desc' }, { id: 'desc' }],
    take: PAGE + 1,
    include: { item: { select: { words: true, kind: true, botId: true } } },
  });
  const page = rows.slice(0, PAGE);
  return {
    runs: page.map((run) => ({
      runId: run.id,
      itemId: run.itemId,
      brickId: run.item.botId,
      words: run.item.words,
      kind: run.item.kind as ItemKind,
      dueAt: run.dueAt.toISOString(),
      finishedAt: run.finishedAt?.toISOString() ?? null,
      state: run.state as DidRun['state'],
      outcome: run.outcome === 'quiet' || run.outcome === 'spoke' || run.outcome === 'waiting' ? run.outcome : null,
      result: run.result,
      headline: run.headline,
      error: run.error,
      late: run.late,
      fresh: run.fresh,
      ...(run.waitedComputer ? { waitedComputer: true as const } : {}),
      eventId: run.toldEventId ?? run.deliveredEventId,
      told: run.toldEventId !== null,
      manual: run.manual,
    })),
    next: rows.length > PAGE ? `${page[page.length - 1].claimedAt.toISOString()}|${page[page.length - 1].id}` : null,
  };
}

/** Whether this Brick is the signed-in person's own and not waiting deleted: what the screens' routes check first. */
export async function ownsBrickNow(brickId: string, userId: string): Promise<boolean> {
  const brick = await prisma.bot.findUnique({ where: { id: brickId }, select: { roomId: true, ownerId: true, deletedAt: true } });
  return !!brick && ownsBrick(brick, userId);
}

/**
 * The owner's own tap on a screen: Pause, Resume, Mark done, Reopen, Snooze, Run now, Delete, or a change. The same rules as the Brick's own
 * (revision, nothing new starts once it is saved), asked over the person's session instead of by the bot server.
 */
export async function changeFromScreen(ownerId: string, brickId: string, itemId: string, input: Omit<z.infer<typeof itemActionSchema>, 'userId'>): Promise<{ ok: true; item: ItemView; run?: RunNowInfo } | Refused> {
  const owner = await prisma.user.findUnique({ where: { id: ownerId }, select: { uuid: true } });
  if (!owner) return { ok: false, status: 404, error: 'Brick not found' };
  const answer = await changeItem(brickId, itemId, { ...input, userId: owner.uuid });
  if (!answer.ok) return answer;
  // The screen that asked keeps saying which App a watch waits on
  const wake = await prisma.brickWake.findUnique({ where: { itemId } });
  return wake ? { ...answer, item: { ...answer.item, wake: wakeViewOf(wake) } } : answer;
}

/** One item for the owner's own screen. */
export async function readFromScreen(ownerId: string, brickId: string, itemId: string) {
  const owner = await prisma.user.findUnique({ where: { id: ownerId }, select: { uuid: true } });
  if (!owner) return { ok: false as const, status: 404 as const, error: 'Brick not found' };
  return readItem(brickId, itemId, owner.uuid);
}

/**
 * The owner's own yes (or no) to one goal or task using the computer. Only their tap sets it: it is not a change the Brick can make from
 * chat. A yes is for the item as they were shown it (`revision`): one that changed meanwhile is refused, to be read again. A no always
 * holds. Saying yes to a goal covers the checks it set for itself; so does taking it back.
 */
export async function allowComputerFromScreen(ownerId: string, brickId: string, itemId: string, allowed: boolean, revision?: number): Promise<{ ok: true; item: ItemView } | Refused> {
  const item = await prisma.brickItem.findFirst({ where: { id: itemId, ownerId, botId: brickId, state: { not: 'deleted' }, kind: { not: 'reminder' } } });
  if (!item) return { ok: false, status: 404, error: 'Not found' };
  const data = { computer: allowed, ...(allowed ? {} : { computerWaitSince: null }) };
  const changed = { ok: false as const, status: 409 as const, error: 'This changed since you saw it' };
  if (allowed && revision === undefined) return changed;
  return prisma.$transaction(async (tx) => {
    // The lock a new item is made under: a check being made copies its goal's answer, so it is made wholly before or after this one
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`brick-items:${ownerId}`}))`;
    // The item first: a change to it holds its row, so the yes is checked against what that change saved
    const moved = await tx.brickItem.updateMany({ where: { id: item.id, ownerId, ...(allowed ? { revision } : {}) }, data });
    if (moved.count === 0) return changed;
    await tx.brickItem.updateMany({ where: { parentId: item.id, ownerId, kind: { not: 'reminder' } }, data });
    return { ok: true as const, item: viewOf({ ...item, ...data }) };
  });
}

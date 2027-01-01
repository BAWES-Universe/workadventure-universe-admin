import { randomUUID } from 'node:crypto';
import { Prisma, type BotsAiProvider } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { kindInfo } from '@/lib/ai-key-kinds';
import { getBrickLimits, getUniverseAiReplyLimits } from '@/lib/bot-limits';
import { RUN_TRIES } from '@/lib/bot-limit-values';
import { endTaskCards } from '@/lib/bot-actions';
import { OWN_KEY_PREFIX, UNIVERSE_AI_REF } from '@/lib/universe-ai';
import { repliesPerWindowFor } from '@/lib/credit-replies';
import { checkAndRecord, recheckIfDue } from '@/lib/ai-key-health';
import { askRefusedModelsIfDue } from '@/lib/ai-key-model-marks';
import { noModelWorks } from '@/lib/ai-key-model-list';
import { AI_KEY_KINDS } from '@/lib/ai-key-kinds';
import { ACCEPTS_ALL, type BotServerAccepts } from '@/lib/brick-server-accepts';
import { runningExtra } from '@/lib/meter-grants';
import { extraFor } from '@/lib/limit-extras';
import { windowStart } from '@/lib/reply-limits';
import { clearCheckReferences } from '@/lib/brick-check-clear';
import { checkpointsOf, historiesOf, hiddenCheckResult, grantedEntries, raisedSchema, recordSeen, recordTold, type CheckHistory, type Checkpoint } from '@/lib/brick-check-records';
import { ownerAskingThrough } from '@/lib/brick-make';
import { templateRoutineGate } from '@/lib/brick-template-use';
import { NOTES_MAX, NOTE_MAX_CHARS, type NightNote } from '@/lib/overnight-notes';
import { TIME_ZONE_KEY, WORKWEEK_KEY, firstDue, isTimeZone, ownZone, nextDue, readCadence, readWorkweek, repeatMinutes, snoozePlan, hasHours, withinHours, type Cadence } from '@/lib/brick-item-time';

/**
 * Goals and tasks (game #2002, Brick 11): Universe's own scheduler.
 *
 * A person gives their Brick a reminder, a schedule, a watch or a goal in their own words, and it keeps working while they
 * are away. Orbit keeps every one with its owner, its Brick, what it is, how often, the zone it was set in, when it is next
 * due, its state and who set it. The bot server asks Orbit for what is due and runs it; no provider timer ever starts a run.
 *
 * What holds everywhere:
 *  - A run happens once per due time. The pair (item, due time) is unique in the database and an item is claimed under a row
 *    lock, so two servers, a retry or a double ask never run the same due time twice.
 *  - Paused, done or deleted means nothing more runs, and a Brick that is off or deleted runs nothing. Every change that must
 *    stop work that already started (pause, done, delete, change, reopen) raises the item's revision; a run belongs to one
 *    revision, and the bot server asks again before each step that reaches outside Universe (`checkRun`).
 *  - After an outage there is at most one catch-up: a reminder or briefing comes once and says it is late, a watch or a goal
 *    does one fresh check. Never a backlog.
 *  - Only the owner sets one, in their own Brick's direct messages (the bot server only asks on their behalf). The Brick for
 *    guests never sets one: it has no bot row. Deleting a Brick pauses all its items at once and Undo never switches them
 *    back on.
 *  - Never AI in the background for someone who did not ask: an account that never asked for one has no rows, so nothing
 *    runs for it.
 */

// 'dream' is "Go over our chats at night" (universe-ux #135): one per Brick, run like a briefing, but it says nothing: it leaves notes
export const ITEM_KINDS = ['reminder', 'schedule', 'watch', 'goal', 'dream'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
export const ITEM_STATES = ['on', 'paused', 'done', 'deleted'] as const;
export type ItemState = (typeof ITEM_STATES)[number];

// Work cards and scheduled runs share the same retry limit.
export { RUN_TRIES as MAX_TRIES };
const MINUTE = 60 * 1000;
/** Inside the scheduler only, never a setting: a run this far behind its time is told as late. */
const LATE_GRACE = 15 * MINUTE;
/** How late a check that keeps to hours may be taken up and still count as on time: the time between two asks, no more. */
const HOURS_SLACK = 2 * MINUTE;
const DAY = 24 * 60 * MINUTE;
/** How many of each (handed out again, asked for, due) one ask for work looks at, at most. The next ask takes the rest. */
const CLAIM_BATCH = 50;
/**
 * The lists of one ask share a batch, so a full one does not make the ask three times as heavy. Each keeps half a batch for itself, so
 * one never starves another.
 */
const roomLeft = (limit: number, taken: number) => Math.max(limit - taken, Math.ceil(limit / 2));
/** How many waiting items one ask looks at again. The next ask carries on after them, so every one is reached in turn. */
const WAITING_PAGE = 50;
/** Where each kind of bot server got to among the waiting items. Only an order of work: after a restart it starts from the first. */
const waitingCursor = new Map<string, string>();

export const stepsSchema = z.array(z.object({ text: z.string().trim().min(1).max(200), state: z.enum(['todo', 'doing', 'done']) }).strict()).max(30);
const person = z.string().trim().min(1).max(320);
const words = z.string().trim().min(1, 'words cannot be empty').max(2000, 'words must be at most 2000 characters');
const line = (max: number) => z.string().trim().min(1).max(max);

/** A new reminder, schedule, watch or goal, as the bot server sends it for the owner of the Brick that asks. */
export const newItemSchema = z
  .object({
    userId: person,
    kind: z.enum(ITEM_KINDS),
    words,
    /** A watch: when it should speak. */
    condition: line(1000).nullish(),
    /** A goal: the outcome the person named. */
    outcome: line(1000).nullish(),
    cadence: z.unknown(),
    /** The zone the person's words were meant in. None: the zone Orbit keeps for them. */
    timeZone: z.string().max(64).nullish(),
    /** A goal with no timed check says what it waits for. */
    waitingFor: line(300).nullish(),
    /** The goal that set this check for itself. Only a goal of the same person; makes it `setBy` brick. */
    parentId: z.string().max(64).nullish(),
  })
  .strict();
export type NewItemInput = z.infer<typeof newItemSchema>;

/** What can change on an item. Nothing here changes its Brick, owner or who set it. */
export const itemChangeSchema = z
  .object({
    words: words.optional(),
    condition: line(1000).nullish(),
    outcome: line(1000).nullish(),
    cadence: z.unknown().optional(),
    timeZone: z.string().max(64).optional(),
    waitingFor: line(300).nullish(),
    statusLine: line(300).nullish(),
    steps: stepsSchema.optional(),
  })
  .strict();

export const ITEM_ACTIONS = ['pause', 'resume', 'done', 'reopen', 'delete', 'change', 'snooze', 'keep', 'run'] as const;

/** What a goal can ask its person once: it is not sure it reached its outcome, or the date it cared about has passed. */
export const GOAL_ASKS = ['unsure', 'date_passed'] as const;
export type GoalAsk = (typeof GOAL_ASKS)[number];
export const itemActionSchema = z
  .object({
    userId: person,
    action: z.enum(ITEM_ACTIONS),
    /** done: the result in a line. */
    result: line(1000).nullish(),
    change: itemChangeSchema.optional(),
    /** run (Run now): the owner's tap as its own idempotency key. Asking again with the same key finds the same run, whatever has happened since. */
    key: z.string().trim().min(1).max(64).optional(),
    /** run, from the waiting card's "Go on": the account it named (`goOn.key`). Refused when the Brick is on another one by now. */
    onKey: z.string().min(1).max(200).optional(),
    /** An answer to a goal's question: the run that asked it (the screen list's `askRun`). Refused once that question is no longer the open one. */
    askRun: z.string().min(1).max(36).optional(),
  })
  .strict();

export interface ItemView {
  id: string;
  brickId: string;
  kind: ItemKind;
  words: string;
  condition: string | null;
  outcome: string | null;
  cadence: Cadence;
  timeZone: string;
  /** When it next runs: the snoozed occurrence while one is snoozed, otherwise the next regular one. */
  nextDueAt: string | null;
  /** Where the recurrence itself comes next, whether or not an occurrence is snoozed (the same as `nextDueAt` when none is). */
  nextRegularAt: string | null;
  /** The snoozed occurrence that is still to run (it is `nextDueAt`), or null when nothing is snoozed. */
  snoozedUntil: string | null;
  waitingFor: string | null;
  statusLine: string | null;
  steps: { text: string; state: 'todo' | 'doing' | 'done' }[];
  state: ItemState;
  setBy: 'you' | 'brick';
  revision: number;
  parentId: string | null;
  pausedBy: 'owner' | 'brick_deleted' | 'goal' | 'template' | null;
  result: string | null;
  doneAt: string | null;
  lastRunAt: string | null;
  /** Since when it waits because the person's usage for goals and tasks is used up; null when it is not waiting. */
  heldSince: string | null;
  /** It waits and the person has no Universe AI usage at all, so nothing says when it carries on. */
  noUsage?: true;
  /**
   * It waits for their word: the Brick is on an AI account of their own that they have not said go on for. `account` is its name on the
   * card, and `key` goes back with "Go on" so the word is for that account.
   */
  goOn?: { account: string; key: string };
  /** The one question this goal has open for its person (close it, keep going, change it), or null. */
  asking: GoalAsk | null;
  /** The owner said yes to it using the computer. */
  computer: boolean;
  createdAt: string;
}

type ItemRow = Prisma.BrickItemGetPayload<object>;

/** An item as everything that reads one sees it. */
export function viewOf(row: ItemRow): ItemView {
  const steps = stepsSchema.safeParse(row.steps);
  const noUsage = row.heldSince !== null && row.heldNoUsage;
  return {
    id: row.id,
    brickId: row.botId,
    kind: row.kind as ItemKind,
    words: row.words,
    condition: row.condition,
    outcome: row.outcome,
    cadence: readCadence(row.cadence) ?? { type: 'none' },
    timeZone: row.timeZone,
    // With no usage at all, the time kept is only when it is looked at again, never one it carries on at
    nextDueAt: noUsage ? null : (row.nextDueAt?.toISOString() ?? null),
    nextRegularAt: noUsage ? null : ((row.regularDueAt ?? row.nextDueAt)?.toISOString() ?? null),
    // A snoozed occurrence that then waits for usage is put off by that wait: its next due time is when the usage is back, not the snooze
    snoozedUntil: row.snoozedUntil && row.nextDueAt && row.heldSince === null ? row.nextDueAt.toISOString() : null,
    waitingFor: row.waitingFor,
    statusLine: row.statusLine,
    steps: steps.success ? steps.data : [],
    state: row.state as ItemState,
    setBy: row.setBy === 'brick' ? 'brick' : 'you',
    revision: row.revision,
    parentId: row.parentId,
    pausedBy: row.pausedBy === 'owner' || row.pausedBy === 'brick_deleted' || row.pausedBy === 'goal' || row.pausedBy === 'template' ? row.pausedBy : null,
    result: row.result,
    doneAt: row.doneAt?.toISOString() ?? null,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    heldSince: row.heldSince?.toISOString() ?? null,
    ...(noUsage ? { noUsage: true as const } : {}),
    asking: row.askKind === 'unsure' || row.askKind === 'date_passed' ? row.askKind : null,
    computer: row.computer,
    createdAt: row.createdAt.toISOString(),
  };
}

export type Refused = {
  ok: false;
  status: 400 | 404 | 409 | 422;
  error: string;
  /** What the bot server can say to the person, as a code: needs_time_zone, too_often, too_many, past, off. */
  code?: 'needs_time_zone' | 'too_often' | 'too_many' | 'past' | 'off' | 'needs_wait' | 'needs_goal' | 'wrong_state' | 'needs_setup' | 'busy' | 'no_room' | 'no_usage' | 'runs_a_day' | 'account_changed';
  /** The setting that decided it, when there is one. */
  limit?: number;
  /** no_room: when the usage that held it back is there again. */
  until?: string;
};

/** The person's own settings the Brick reads before it sets anything: their zone and the days they work. Never guessed. */
export async function itemSettings(viaBrickId: string, userId: string): Promise<({ ok: true; timeZone: string | null; workdays: number[] | null } & { limits: Awaited<ReturnType<typeof getBrickLimits>> }) | Refused> {
  const ownerId = await ownerAskingThrough(viaBrickId, userId);
  if (!ownerId) return { ok: false, status: 404, error: 'Brick not found' };
  const [rows, limits] = await Promise.all([
    prisma.userPreference.findMany({ where: { userId: ownerId, key: { in: [TIME_ZONE_KEY, WORKWEEK_KEY] } }, select: { key: true, value: true } }),
    getBrickLimits(),
  ]);
  const zone = rows.find((row) => row.key === TIME_ZONE_KEY)?.value;
  return {
    ok: true,
    timeZone: isTimeZone(zone) ? zone : null,
    workdays: readWorkweek(rows.find((row) => row.key === WORKWEEK_KEY)?.value),
    limits,
  };
}

/** Keeps the days a person works (their answer to the Brick's one-line question). Only for the owner of the Brick that asks. */
export async function keepWorkweek(viaBrickId: string, userId: string, days: number[]): Promise<{ ok: true; workdays: number[] } | Refused> {
  const ownerId = await ownerAskingThrough(viaBrickId, userId);
  if (!ownerId) return { ok: false, status: 404, error: 'Brick not found' };
  const workdays = readWorkweek({ days });
  if (!workdays) return { ok: false, status: 400, error: 'days must be 1 to 7 different days, 0 (Sunday) to 6' };
  const value = { days: workdays } as Prisma.InputJsonValue;
  await prisma.userPreference.upsert({ where: { userId_key: { userId: ownerId, key: WORKWEEK_KEY } }, create: { userId: ownerId, key: WORKWEEK_KEY, value }, update: { value } });
  return { ok: true, workdays };
}

/**
 * The AI account of the owner's own a Brick is on, when that is who pays: its name as a card says it, and the key that "Go on" sends
 * back. Null when Universe AI pays, or the account is not theirs.
 */
export async function ownAccountOf(bot: { aiProviderRef: string | null; ownerId: string | null; aiModel: string | null }): Promise<{ account: string; key: string } | null> {
  const key = bot.aiProviderRef;
  if (!key || (await paidByUniverse(prisma, bot))) return null;
  const own = await prisma.botsAiProvider.findFirst({ where: { providerId: key, ownerId: bot.ownerId }, select: { name: true, settings: true } });
  if (!own) return null;
  // A vendor's own name where there is one; an address of theirs goes by the name they gave the key
  const kind = kindInfo((own.settings as { kind?: unknown } | null)?.kind);
  return { account: kind?.group === 'hosted' ? kind.label : own.name, key };
}

/** The items as their owner sees them: one that waits for their word on an AI account of their own says which. */
async function viewsForOwner(botId: string, rows: ItemRow[]): Promise<ItemView[]> {
  const waits = (row: ItemRow) => row.state === 'on' && row.heldSince !== null;
  const bot = rows.some(waits) ? await prisma.bot.findUnique({ where: { id: botId }, select: { aiProviderRef: true, ownerId: true, aiModel: true } }) : null;
  const own = bot ? await ownAccountOf(bot) : null;
  if (!own) return rows.map(viewOf);
  return rows.map((row) => ({ ...viewOf(row), ...(waits(row) && row.heldGoOnRef !== own.key ? { goOn: own } : {}) }));
}

/** The owner's items for one of their Bricks, the ones still wanted (not deleted), the soonest due first. */
export async function listItems(viaBrickId: string, userId: string): Promise<{ ok: true; items: ItemView[] } | Refused> {
  const ownerId = await ownerAskingThrough(viaBrickId, userId);
  if (!ownerId) return { ok: false, status: 404, error: 'Brick not found' };
  const rows = await prisma.brickItem.findMany({
    // Going over chats at night is not one of their goals and tasks: the Brick's page shows it on its own (lib/overnight.ts)
    where: { ownerId, botId: viaBrickId, kind: { not: 'dream' }, state: { not: 'deleted' } },
    orderBy: [{ nextDueAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }, { id: 'asc' }],
  });
  return { ok: true, items: await viewsForOwner(viaBrickId, rows) };
}

/** One item of the owner's, for the Brick it belongs to. */
export async function readItem(viaBrickId: string, itemId: string, userId: string): Promise<{ ok: true; item: ItemView } | Refused> {
  const ownerId = await ownerAskingThrough(viaBrickId, userId);
  if (!ownerId) return { ok: false, status: 404, error: 'Brick not found' };
  const row = await prisma.brickItem.findFirst({ where: { id: itemId, ownerId, botId: viaBrickId, state: { not: 'deleted' } } });
  return row ? { ok: true, item: (await viewsForOwner(viaBrickId, [row]))[0] } : { ok: false, status: 404, error: 'Not found' };
}

/** Whether a change makes it ask for something else, so an earlier yes to use the computer no longer covers it. */
function asksSomethingElse(row: ItemRow, change: z.infer<typeof itemChangeSchema>): boolean {
  return (
    (change.words !== undefined && change.words !== row.words) ||
    (row.kind === 'watch' && change.condition !== undefined && change.condition !== row.condition) ||
    (row.kind === 'goal' && change.outcome !== undefined && change.outcome !== row.outcome)
  );
}

/** Which cadences make sense for each kind: a reminder is a moment or a daily time; a watch or briefing repeats; a goal repeats or just waits, never a single moment. */
function cadenceFits(kind: ItemKind, cadence: Cadence): boolean {
  if (kind === 'reminder') return cadence.type === 'once' || cadence.type === 'daily';
  if (kind === 'schedule') return cadence.type === 'daily' || cadence.type === 'every';
  if (kind === 'watch') return cadence.type === 'every' || cadence.type === 'daily';
  if (kind === 'dream') return cadence.type === 'daily';
  // A goal lasts until its outcome is reached, so it is never a single moment: a date it cares about is a check it sets (a reminder or a
  // watch under it). It repeats, or it just waits and says for what.
  return cadence.type !== 'once';
}

/**
 * A routine that came with a template was checked against the shortest wait when it arrived. The setting can be raised while it is off,
 * so it is checked again against the setting as it is when the owner turns it on.
 */
function templateRoutineTooOften(cadence: Cadence | null, shortestRepeat: number): Refused | null {
  const gap = cadence ? repeatMinutes(cadence) : null;
  if (gap !== null && gap < shortestRepeat) return { ok: false, status: 422, code: 'too_often', limit: shortestRepeat, error: `the shortest wait between two runs is ${shortestRepeat} minutes` };
  return null;
}

/**
 * What a cadence needs to be set, as a refusal when it can't be: a shorter wait than the setting allows, a moment that has
 * already passed, or (goal) nothing timed and nothing to say it waits for.
 */
function cadenceProblem(kind: ItemKind, cadence: Cadence | null, timeZone: string, now: Date, shortestRepeat: number, waitingFor: string | null | undefined): Refused | null {
  if (!cadence) return { ok: false, status: 400, error: 'cadence must be once (at), daily (time and days), every (minutes) or none' };
  if (!cadenceFits(kind, cadence)) return { ok: false, status: 400, error: `a ${kind} cannot use a ${cadence.type} cadence` };
  const gap = repeatMinutes(cadence);
  if (gap !== null && gap < shortestRepeat) return { ok: false, status: 422, code: 'too_often', limit: shortestRepeat, error: `the shortest wait between two runs is ${shortestRepeat} minutes` };
  if (cadence.type === 'none' && !waitingFor) return { ok: false, status: 422, code: 'needs_wait', error: 'a goal with no timed check says what it waits for (waitingFor)' };
  if (cadence.type !== 'none' && firstDue(cadence, timeZone, now) === null) return { ok: false, status: 422, code: 'past', error: 'that time has already passed' };
  return null;
}

/**
 * The owner gives their Brick a reminder, a schedule, a watch or a goal. It starts "on" and is due at its first time. A
 * check a goal sets for itself (`parentId`) is "set by Brick"; everything else is "set by you". Refused, with a code the
 * Brick can say plainly: no zone known yet, asked to repeat too often, the person has too many, or the time has passed.
 */
export async function createItem(viaBrickId: string, input: NewItemInput, now: Date = new Date()): Promise<{ ok: true; item: ItemView } | Refused> {
  const ownerId = await ownerAskingThrough(viaBrickId, input.userId);
  if (!ownerId) return { ok: false, status: 404, error: 'Brick not found' };
  const brick = await prisma.bot.findUnique({ where: { id: viaBrickId }, select: { enabled: true } });
  // A Brick that is switched off runs nothing, so nothing is set for it
  if (!brick?.enabled) return { ok: false, status: 409, code: 'off', error: 'This Brick is switched off' };
  const cadence = readCadence(input.cadence);
  const limits = await getBrickLimits();
  let timeZone = input.timeZone === undefined || input.timeZone === null ? null : ownZone(input.timeZone);
  if (timeZone !== null && !isTimeZone(timeZone)) return { ok: false, status: 400, error: 'timeZone must be a time zone like Asia/Kuwait' };
  if (timeZone === null) {
    const kept = (await prisma.userPreference.findUnique({ where: { userId_key: { userId: ownerId, key: TIME_ZONE_KEY } }, select: { value: true } }))?.value;
    if (!isTimeZone(kept)) return { ok: false, status: 422, code: 'needs_time_zone', error: 'No time zone is kept for this person yet' };
    timeZone = ownZone(kept);
  }
  if (input.kind === 'watch' && !input.condition) return { ok: false, status: 400, error: 'a watch needs the condition it speaks for' };
  if (input.kind === 'goal' && !input.outcome) return { ok: false, status: 400, error: 'a goal needs the outcome the person named' };
  // A goal is always the top of its own tree: only its checks (reminders, schedules, watches) hang under it, so one stop reaches them all
  if (input.kind === 'goal' && input.parentId) return { ok: false, status: 400, error: 'a goal cannot be set under another goal' };
  const problem = cadenceProblem(input.kind, cadence, timeZone, now, limits.shortestRepeat, input.waitingFor);
  if (problem) return problem;
  const settled = cadence as Cadence;
  const due = firstDue(settled, timeZone, now);

  return prisma.$transaction(async (tx) => {
    // One at a time per person, so two asks that arrive together can't both take the last place
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`brick-items:${ownerId}`}))`;
    // The Brick is looked at again under a lock held to the insert: deleting it (or switching it off) waits for this one, and pauses what it
    // made, or comes first and this one is refused. Nothing is ever set on a Brick that is gone.
    const alive = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "bots" WHERE "id" = ${viaBrickId} AND "enabled" = true AND "deleted_at" IS NULL FOR SHARE`);
    if (!alive.length) return { ok: false as const, status: 409 as const, code: 'off' as const, error: 'This Brick is switched off' };
    let parentId: string | null = null;
    // A check a goal sets for itself is part of that goal: it may use the computer when the goal may
    let computer = false;
    if (input.parentId) {
      const goal = await tx.brickItem.findFirst({ where: { id: input.parentId, ownerId, botId: viaBrickId, kind: 'goal', state: 'on' }, select: { id: true, computer: true } });
      if (!goal) return { ok: false as const, status: 422 as const, code: 'needs_goal' as const, error: 'A check is set by a goal of this person that is on' };
      // A goal may set as many checks as a person may have goals and tasks, never more: checks are not a way round the limit
      const checks = await tx.brickItem.count({ where: { parentId: goal.id, state: { in: ['on', 'paused'] } } });
      if (checks >= limits.itemsPerPerson) return { ok: false as const, status: 422 as const, code: 'too_many' as const, limit: limits.itemsPerPerson, error: `${limits.itemsPerPerson} checks for one goal is the most` };
      parentId = goal.id;
      computer = goal.computer;
    } else if (input.kind === 'dream') {
      // Asked twice is asked once: the one already on stays
      const on = await tx.brickItem.findFirst({ where: { ownerId, botId: viaBrickId, kind: 'dream', state: 'on' } });
      if (on) return { ok: true as const, item: viewOf(on) };
    } else {
      const have = await tx.brickItem.count({ where: { ownerId, parentId: null, kind: { not: 'dream' }, state: { in: ['on', 'paused'] } } });
      if (have >= limits.itemsPerPerson) return { ok: false as const, status: 422 as const, code: 'too_many' as const, limit: limits.itemsPerPerson, error: `${limits.itemsPerPerson} goals and tasks at once is the most` };
    }
    const row = await tx.brickItem.create({
      data: {
        ownerId,
        botId: viaBrickId,
        kind: input.kind,
        words: input.words,
        condition: input.kind === 'watch' ? input.condition ?? null : null,
        outcome: input.kind === 'goal' ? input.outcome ?? null : null,
        cadence: settled as unknown as Prisma.InputJsonValue,
        timeZone: timeZone!,
        nextDueAt: due,
        waitingFor: settled.type === 'none' ? input.waitingFor ?? null : null,
        setBy: parentId ? 'brick' : 'you',
        parentId,
        computer,
      },
    });
    return { ok: true as const, item: viewOf(row) };
  });
}

type Tx = Prisma.TransactionClient;

/** Locks one item for the rest of the transaction and reads it. Everything that changes an item goes through this. */
export async function lockedItem(tx: Tx, where: { id: string; ownerId?: string; botId?: string }): Promise<ItemRow | null> {
  const found = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT "id" FROM "brick_items"
    WHERE "id" = ${where.id}
      ${where.ownerId ? Prisma.sql`AND "owner_id" = ${where.ownerId}` : Prisma.empty}
      ${where.botId ? Prisma.sql`AND "bot_id" = ${where.botId}` : Prisma.empty}
    FOR UPDATE`);
  return found.length ? tx.brickItem.findUnique({ where: { id: where.id } }) : null;
}

/**
 * Whether the Brick a notice is for is still the person's own and on, held (shared) to the end of the transaction so it cannot be switched off, deleted or
 * handed to another owner while the notice is being handed out. Taken BEFORE the item's own row, in the order a Brick's deletion takes them (the Brick, then its items).
 */
export async function holdOwnBrick(tx: Tx, botId: string, ownerId: string): Promise<boolean> {
  const found = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT "id" FROM "bots" WHERE "id" = ${botId} AND "enabled" = true AND "deleted_at" IS NULL AND "room_id" IS NULL AND "owner_id" = ${ownerId} FOR SHARE`);
  return found.length === 1;
}

export const slowerCheckSchema = z.object({
  action: z.literal('slowHeld'),
  waitId: z.string().datetime(),
  minutes: z.union([z.literal(480), z.literal(720), z.literal(1440)]),
}).strict();

/** Change only the interval following this wait. The delivery, next check and account-bound Go on stay intact. */
export async function slowHeldCheck(ownerId: string, botId: string, id: string, input: z.infer<typeof slowerCheckSchema>, now = new Date()): Promise<{ ok: true; item: ItemView } | Refused> {
  const limits = await getBrickLimits();
  return prisma.$transaction(async (tx): Promise<{ ok: true; item: ItemView } | Refused> => {
    if (!(await holdOwnBrick(tx, botId, ownerId))) return { ok: false, status: 404, error: 'Brick not found' };
    const row = await lockedItem(tx, { id, ownerId, botId });
    if (!row || row.state === 'deleted') return { ok: false, status: 404, error: 'Not found' };
    const cadence = readCadence(row.cadence);
    if (row.state !== 'on' || row.kind !== 'watch' || row.heldSince?.toISOString() !== input.waitId ||
        !row.nextDueAt || row.nextDueAt <= now || row.heldNoUsage || cadence?.type !== 'every' || input.minutes <= cadence.minutes ||
        (hasHours(cadence) && input.minutes === 1440)) {
      return { ok: false, status: 409, code: 'wrong_state', error: 'This check can no longer be slowed from this message' };
    }
    // A whole-day interval cannot carry hours. Never remove a window to make the change fit.
    const next = { ...cadence, minutes: input.minutes };
    const problem = cadenceProblem('watch', next, row.timeZone, now, limits.shortestRepeat, row.waitingFor);
    if (problem) return problem;
    return { ok: true, item: viewOf(await tx.brickItem.update({ where: { id }, data: { cadence: next } })) };
  });
}

/** Gives the checks a goal set the goal's own change (pause, resume, done, delete), in the same transaction. */
async function moveChecks(tx: Tx, goalId: string, from: ItemState[], data: Prisma.BrickItemUpdateManyMutationInput, now: Date, recompute: boolean, onlyPausedBy?: string[]) {
  const checks = await tx.brickItem.findMany({ where: { parentId: goalId, state: { in: from }, ...(onlyPausedBy ? { pausedBy: { in: onlyPausedBy } } : {}) } });
  for (const check of checks) {
    if (data.state === 'deleted' && await lockedItem(tx, { id: check.id })) await clearCheckReferences(tx, check.id);
    const cadence = readCadence(check.cadence);
    // A one-off check whose moment passed while its goal was paused is due now, once, like a one-off that is resumed on its own
    const due = recompute && cadence ? (firstDue(cadence, check.timeZone, now) ?? (cadence.type === 'once' ? now : null)) : null;
    await tx.brickItem.update({ where: { id: check.id }, data: { ...data, ...NOT_HELD, ...NOT_SNOOZED, nextDueAt: due, revision: { increment: 1 } } });
    // A check that is over has no card that can still be said yes to
    if (data.state === 'done' || data.state === 'deleted') await endTaskCards(tx, check.botId, check.id, now);
  }
}

/** Whether the goal a check belongs to is on. */
export async function goalIsOn(tx: Tx, goalId: string): Promise<boolean> {
  return (await tx.brickItem.findUnique({ where: { id: goalId }, select: { state: true } }))?.state === 'on';
}

/** Whatever changes an item's state or time ends a wait for usage: nothing is held or owed any more, and a new wait starts from nothing. */
const NEW_WAIT = { heldToldAt: null, heldNoticeAt: null, heldTimes: 0, heldToldUntil: null, heldEventId: null, heldDelivery: null } as const;
const NOT_HELD = { heldSince: null, heldNoUsage: false, heldGoOnRef: null, ...NEW_WAIT } as const;

/** Whatever takes an item out of "on", or sets its time afresh, ends a snoozed occurrence: nothing is snoozed and the recurrence stands alone. */
const UNSNOOZED = { regularDueAt: null, snoozedUntil: null } as const;
const NOT_SNOOZED = { ...UNSNOOZED, computerWaitSince: null } as const;

/** What the person's answer, or the end of the goal, does to its open question: none is open, none is owed. */
const NOT_ASKING = { askKind: null, askRunId: null, askToldAt: null } as const;

/** The kinds of question a person already answered "keep going" to for this goal. */
const keptKinds = (row: { askKept: string | null }): string[] => (row.askKept ?? '').split(',').filter(Boolean);
/** Kept beside the answered kinds while the open question is one about a found outcome (`askAgain`), so it is put once. */
const FOUND = 'found';
/** How many quiet looks in a row end a watch with more to say, when none of them could read everything. */
const QUIET_LOOKS = 3;
/** How long a found outcome's unsaid question is kept from a plain one. */
const FOUND_HOLDS = 24 * 60 * 60_000;
/** "Once a day", with room for a check that runs at the same time each day and a question confirmed a little after its report. */
const ASK_AGAIN_MS = 23 * 60 * MINUTE;

const wrongState = (state: string): Refused => ({ ok: false, status: 409, code: 'wrong_state', error: `That is not possible while it is ${state}` });

/**
 * A done goal, task or check taking its place again (Reopen, or Snooze on one that was just delivered) keeps to the same rules as
 * setting a new one: its Brick is on, a check's goal is on, and the person's goals and tasks (or the goal's checks) are under the most.
 * Asked inside the person's lock, so nothing else of theirs changes meanwhile. Null when it may come back.
 */
async function comingBackProblem(tx: Prisma.TransactionClient, row: ItemRow, ownerId: string, limits: Awaited<ReturnType<typeof getBrickLimits>>) {
  const bot = await tx.bot.findUnique({ where: { id: row.botId }, select: { enabled: true, deletedAt: true } });
  if (!bot?.enabled || bot.deletedAt) return { ok: false as const, status: 409 as const, code: 'off' as const, error: 'This Brick is switched off' };
  if (row.parentId) {
    if (!(await goalIsOn(tx, row.parentId))) return { ok: false as const, status: 409 as const, code: 'needs_goal' as const, error: 'A check comes back only while its goal is on' };
    const checks = await tx.brickItem.count({ where: { parentId: row.parentId, state: { in: ['on', 'paused'] } } });
    if (checks >= limits.itemsPerPerson) return { ok: false as const, status: 422 as const, code: 'too_many' as const, limit: limits.itemsPerPerson, error: `${limits.itemsPerPerson} checks for one goal is the most` };
  } else {
    const have = await tx.brickItem.count({ where: { ownerId, parentId: null, kind: { not: 'dream' }, state: { in: ['on', 'paused'] } } });
    if (have >= limits.itemsPerPerson) return { ok: false as const, status: 422 as const, code: 'too_many' as const, limit: limits.itemsPerPerson, error: `${limits.itemsPerPerson} goals and tasks at once is the most` };
  }
  return null;
}

/** What Run now answers with: the run it asked for (or found), so a screen or the Brick can say it started and look it up in "Everything Brick did". */
export interface RunNowInfo {
  runId: string;
  /** queued: waiting for the bot server to take it; claimed: it has it. After that, how it ended. */
  state: 'queued' | 'claimed' | 'done' | 'failed' | 'dropped';
  /** True when this key (or this still waiting run) had already been asked: nothing new was made. */
  replay: boolean;
}

const runInfo = (run: { id: string; state: string }, replay: boolean): RunNowInfo => ({ runId: run.id, state: run.state as RunNowInfo['state'], replay });

/** Whether a Run now request, or a run already queued, may use this item as it is: on, or paused by the owner themselves. */
/** A run the owner asked for that was dropped before the bot server was ever handed it (0 tries): it never ran, so it never counts in the runs a day. */
export const NEVER_RAN = { state: 'dropped', attempts: 0 } as const;
/** Only what Universe AI ran counts in a person's runs a day (a run records it: `universeAi`): a Brick on their own key is never limited by them, and what it ran is never counted, whatever key it has later. */
export const UNIVERSE_AI_RUN = { universeAi: true } as const;

const manualMayRun = (item: { state: string; pausedBy: string | null }): boolean => item.state === 'on' || (item.state === 'paused' && (item.pausedBy === 'owner' || item.pausedBy === null));

/**
 * Run now: one extra run of this item, when the owner asks for it. A run like any other (the same claim hands it to the bot server, with
 * the same usage, runs a day and funding checks, the same lease, effect approvals and delivery), asked for by a tap instead of by the clock.
 * What makes it different is only what it does NOT touch: the recurrence is not moved (the next scheduled time stays), it ends no
 * one-off, and a pause the owner chose is not undone. It is never made by editing the next due time or by switching the item on.
 *
 * Allowed on an item that is on, or one the owner paused (an individual pause keeps nothing from running when they ask for it). Refused while
 * the Brick is off or deleted (there is no bot-wide hold in Universe yet: this is the one place it would be added, beside the Brick), for
 * a routine that came with a template and is not turned on, for a check whose goal is paused, for one that is done, and while a run of
 * this item is running (`busy`). Asked with the same `key`, or again while its run still waits, it is the same run: never two.
 */
async function requestRun(tx: Tx, row: ItemRow, ownerId: string, key: string | null, onKey: string | undefined, now: Date, roomSettings: RoomSettings, limits: Awaited<ReturnType<typeof getBrickLimits>>): Promise<{ ok: true; item: ItemView; run?: RunNowInfo } | Refused> {
  const view = viewOf(row);
  // The same tap again finds the run it made, whatever has happened to it or the item since
  if (key) {
    const same = await tx.brickItemRun.findFirst({ where: { itemId: row.id, requestKey: key }, select: { id: true, state: true } });
    if (same) return { ok: true, item: view, run: runInfo(same, true) };
    // The same "Go on" again, also after what it let go on has run: it is answered, and nothing more is started
    if (row.heldGoOnKey === key) return { ok: true, item: view };
  }
  if (row.state === 'paused') {
    if (row.pausedBy === 'brick_deleted') return { ok: false, status: 409, code: 'off', error: 'This Brick is switched off' };
    if (row.pausedBy === 'template') return { ok: false, status: 409, code: 'needs_setup', error: 'It came with a template and is not turned on yet' };
    if (row.pausedBy === 'goal') return { ok: false, status: 409, code: 'needs_goal', error: 'A check runs only while its goal is on' };
  } else if (row.state !== 'on') {
    return wrongState(row.state);
  }
  // A check runs only while its goal is on, even a check the owner paused itself (pausing a goal moves only the checks that are on)
  if (row.parentId && !(await goalIsOn(tx, row.parentId))) return { ok: false, status: 409, code: 'needs_goal', error: 'A check runs only while its goal is on' };
  // Only a Brick that is on and still its owner's runs anything
  const bot = await tx.bot.findUnique({ where: { id: row.botId }, select: { enabled: true, deletedAt: true, roomId: true, ownerId: true, aiProviderRef: true, aiModel: true } });
  if (!bot?.enabled || bot.deletedAt || bot.roomId !== null || bot.ownerId !== row.ownerId) return { ok: false, status: 409, code: 'off', error: 'This Brick is switched off' };
  // "Go on" names an account, and the word is for that one only
  if (onKey !== undefined && bot.aiProviderRef !== onKey) return { ok: false, status: 409, code: 'account_changed', error: 'This Brick is on another AI account now' };
  // One run of an item at a time: while one is running it is busy, and while one that was asked for still waits, that is the answer
  let open = await tx.brickItemRun.findFirst({ where: { itemId: row.id, OR: [{ state: 'queued' }, { state: 'claimed', leaseUntil: { gt: now } }] }, orderBy: { claimedAt: 'desc' }, select: { id: true, state: true, claimedAt: true } });
  // One nobody took up in time (the bot server was away, or none asks for this kind) is dropped here as the claim would: it never ran, so it
  // counts for nothing, and this ask starts a new one instead of being told that old one is still coming
  if (open?.state === 'queued' && now.getTime() - open.claimedAt.getTime() > LATE_GRACE) {
    await tx.brickItemRun.update({ where: { id: open.id }, data: { state: 'dropped', error: 'It was not taken up in time', finishedAt: now } });
    open = null;
  }
  if (open?.state === 'queued') return { ok: true, item: view, run: runInfo(open, true) };
  if (open) return { ok: false, status: 409, code: 'busy', error: 'It is running right now' };

  // The usage and the runs a day a watch, briefing or goal takes, checked as a scheduled run is (a reminder is fixed text and takes none)
  let onUniverse = false;
  if (row.kind !== 'reminder') {
    // `limits` was read before the transaction opened: reading it here would take a second connection while this one is held
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`brick-runs:${row.ownerId}`}))`;
    onUniverse = await paidByUniverse(tx, bot);
    const room = onUniverse ? await goalsRoom(row.ownerId, now, tx, roomSettings) : ({ ok: true } as const);
    if (!room.ok && room.noUsage) return { ok: false, status: 409, code: 'no_usage', error: NO_USAGE };
    if (!room.ok) return { ok: false, status: 409, code: 'no_room', until: room.resumesAt.toISOString(), error: 'Your usage for goals and tasks is used up for now' };
    // The runs a day are for Universe AI's usage. A Brick on the owner's own key is never limited by them, and what it runs is not counted.
    if (onUniverse) {
      const since = new Date(now.getTime() - DAY);
      const ofOwner = { ...UNIVERSE_AI_RUN, item: { ownerId: row.ownerId, kind: { not: 'reminder' } } };
      const [today, waiting] = await Promise.all([
        tx.brickItemRun.count({ where: { ...ofOwner, state: { not: 'queued' }, NOT: NEVER_RAN, claimedAt: { gt: since } } }),
        // Only a run that can still be taken up counts: one nobody took up in time never ran and will be dropped, so it holds no place. A run is
        // dropped only once it is older than the grace (as the claim and the ask above do), so one exactly that old still counts.
        tx.brickItemRun.count({ where: { ...ofOwner, state: 'queued', claimedAt: { gte: new Date(now.getTime() - LATE_GRACE) } } }),
      ]);
      if (today + waiting >= limits.runsPerDay) return { ok: false, status: 422, code: 'runs_a_day', limit: limits.runsPerDay, error: `${limits.runsPerDay} runs a day is the most` };
    }
  }

  // One that waits for usage and can run now (their own AI account, or room again) goes on itself: the run that was put off is taken up, with
  // its work saved, and no second run is added beside it. The claim checks the room again. Asked twice it is the same. On their own account
  // this tap is what lets it go on: the claim never does that by itself.
  if (row.state === 'on' && row.heldSince !== null) {
    return { ok: true, item: viewOf(await tx.brickItem.update({ where: { id: row.id }, data: { nextDueAt: now, ...(key ? { heldGoOnKey: key } : {}), ...(onUniverse ? {} : { heldGoOnRef: bot.aiProviderRef }) } })) };
  }

  // The run waits "queued" until the bot server asks for work: the claim makes it the person's run with its lease, after the same checks
  // again. Its own time is when it was asked for; two asked in the same millisecond are told apart by a millisecond.
  for (let step = 0; step < 5; step++) {
    const dueAt = new Date(now.getTime() + step);
    const made = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      INSERT INTO "brick_item_runs" ("id", "item_id", "due_at", "revision", "claimed_at", "lease_until", "attempts", "state", "manual", "request_key", "universe_ai")
      VALUES (${randomUUID()}, ${row.id}, ${dueAt}, ${row.revision}, ${now}, ${now}, 0, 'queued', true, ${key}, ${onUniverse})
      ON CONFLICT ("item_id", "due_at") DO NOTHING
      RETURNING "id"`);
    if (made.length) return { ok: true, item: view, run: { runId: made[0].id, state: 'queued', replay: false } };
  }
  return { ok: false, status: 409, code: 'busy', error: 'It is starting right now' };
}

/**
 * The owner's change to one item: pause, resume, done (with its result), reopen, delete, or change what it says or when.
 * Every one raises the revision, so a run that already started is dropped at its next outside step, and nothing new starts
 * once the change is saved. Pausing, finishing or deleting a goal does the same to the checks it set, and only those.
 * Asked twice (a double tap) the second answer is the item as it is now.
 */
export async function changeItem(viaBrickId: string, itemId: string, input: z.infer<typeof itemActionSchema>, now: Date = new Date()): Promise<{ ok: true; item: ItemView; run?: RunNowInfo } | Refused> {
  const ownerId = await ownerAskingThrough(viaBrickId, input.userId);
  if (!ownerId) return { ok: false, status: 404, error: 'Brick not found' };
  if ((input.key !== undefined || input.onKey !== undefined) && input.action !== 'run') return { ok: false, status: 400, error: 'key and onKey are only for run' };
  const limits = await getBrickLimits();
  // Read before the transaction opens, so the usage check inside it never takes another connection from the pool
  const universe = input.action === 'run' ? await getUniverseAiReplyLimits() : null;
  const roomSettings: RoomSettings | undefined = universe ? { signedIn: universe.signedIn, windowHours: universe.windowHours, goalsShare: limits.goalsShare } : undefined;
  const answer = await prisma.$transaction(async (tx): Promise<{ ok: true; item: ItemView; run?: RunNowInfo } | Refused> => {
    // The person's lock comes first, before any row, the same order as setting one (createItem): so a change, a reopen and a new check
    // under the same goal can never wait on each other in a circle
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`brick-items:${ownerId}`}))`;
    const row = await lockedItem(tx, { id: itemId, ownerId, botId: viaBrickId });
    if (!row || row.state === 'deleted') return { ok: false as const, status: 404 as const, error: 'Not found' };
    // An answer given from an older message must not land on a question asked since, or on a goal that stopped asking
    if (input.askRun !== undefined && !(row.askKind && row.askRunId === input.askRun)) return { ok: false as const, status: 409 as const, code: 'wrong_state' as const, error: 'That question is not the one open now' };
    const cadence = readCadence(row.cadence) ?? ({ type: 'none' } as Cadence);
    const bump = { ...NOT_HELD, revision: { increment: 1 } };
    const finish = async (data: Prisma.BrickItemUpdateInput) => {
      // Not for "keep": that is their answer to it, so they had it
      if (data.askRunId === null && input.action !== 'keep') await dropUnsaidQuestion(tx, row);
      return { ok: true as const, item: viewOf(await tx.brickItem.update({ where: { id: row.id }, data })) };
    };

    switch (input.action) {
      case 'pause': {
        if (row.state === 'paused') return { ok: true as const, item: viewOf(row) };
        if (row.state !== 'on') return wrongState(row.state);
        await moveChecks(tx, row.id, ['on'], { state: 'paused', pausedBy: 'goal' }, now, false);
        return finish({ state: 'paused', pausedBy: 'owner', nextDueAt: null, ...NOT_SNOOZED, ...bump });
      }
      case 'resume': {
        if (row.state === 'on') return { ok: true as const, item: viewOf(row) };
        if (row.state !== 'paused') return wrongState(row.state);
        const bot = await tx.bot.findUnique({ where: { id: row.botId }, select: { enabled: true, deletedAt: true } });
        if (!bot?.enabled || bot.deletedAt) return { ok: false as const, status: 409 as const, code: 'off' as const, error: 'This Brick is switched off' };
        // A check runs only while its goal is on: it is brought back by its goal's Resume, not on its own under a paused goal
        if (row.parentId && !(await goalIsOn(tx, row.parentId))) return { ok: false as const, status: 409 as const, code: 'needs_goal' as const, error: 'A check comes back only while its goal is on' };
        // A routine that came with a template (game #2008) was switched off on purpose: it runs only once its owner's time zone is kept
        // and what the template said the Brick needs is there. It is read on their clock, never the maker's.
        let zone = row.timeZone;
        if (row.pausedBy === 'template') {
          const gate = await templateRoutineGate(tx, row.botId, ownerId, row.timeZone);
          if (!gate.ok) return gate;
          const tooOften = templateRoutineTooOften(cadence, limits.shortestRepeat);
          if (tooOften) return tooOften;
          zone = gate.timeZone;
        }
        // One that was meant for a moment that has passed while it was paused is due now, once; the rest carry on from now
        const due = cadence.type === 'once' ? (firstDue(cadence, zone, now) ?? now) : firstDue(cadence, zone, now);
        // Only the checks its own pause (or the deleted Brick) stopped: one the person paused by itself stays paused
        await moveChecks(tx, row.id, ['paused'], { state: 'on', pausedBy: null }, now, true, ['goal', 'brick_deleted']);
        return finish({ state: 'on', pausedBy: null, nextDueAt: due, timeZone: zone, ...NOT_SNOOZED, ...bump });
      }
      case 'done': {
        if (row.state === 'done') return { ok: true as const, item: viewOf(row) };
        await moveChecks(tx, row.id, ['on', 'paused'], { state: 'done', pausedBy: null, doneAt: now }, now, false);
        await endTaskCards(tx, row.botId, row.id, now);
        // A routine that came with a template and was never turned on stays marked so while done: coming back (Reopen, Snooze) goes through
        // the same gate as Resume, so Done is not a way around it
        // Closed over a question that said the outcome was found: that is the line that shows what closed it
        const found = input.result === undefined && row.askRunId && row.askKind && keptKinds(row).includes(FOUND) ? (await tx.brickItemRun.findUnique({ where: { id: row.askRunId }, select: { result: true } }))?.result : null;
        return finish({ state: 'done', pausedBy: row.pausedBy === 'template' ? 'template' : null, nextDueAt: null, ...NOT_SNOOZED, doneAt: now, result: input.result ?? found ?? row.result, ...NOT_ASKING, ...bump });
      }
      case 'reopen': {
        if (row.state === 'on') return { ok: true as const, item: viewOf(row) };
        if (row.state !== 'done') return wrongState(row.state);
        const refused = await comingBackProblem(tx, row, ownerId, limits);
        if (refused) return refused;
        let zone = row.timeZone;
        if (row.pausedBy === 'template') {
          const gate = await templateRoutineGate(tx, row.botId, ownerId, row.timeZone);
          if (!gate.ok) return gate;
          const tooOften = templateRoutineTooOften(cadence, limits.shortestRepeat);
          if (tooOften) return tooOften;
          zone = gate.timeZone;
        }
        // Starts again from the new revision, counted from now: a one-off that has passed is due now, once
        const due = cadence.type === 'once' ? (firstDue(cadence, zone, now) ?? now) : firstDue(cadence, zone, now);
        return finish({ state: 'on', pausedBy: null, timeZone: zone, doneAt: null, result: null, nextDueAt: due, ...NOT_SNOOZED, failuresInRow: 0, failureTold: false, tellRunId: null, ...NOT_ASKING, askKept: null, ...bump });
      }
      case 'delete': {
        await clearCheckReferences(tx, row.id);
        await moveChecks(tx, row.id, ['on', 'paused', 'done'], { state: 'deleted', pausedBy: null }, now, false);
        await endTaskCards(tx, row.botId, row.id, now);
        return finish({ state: 'deleted', pausedBy: null, nextDueAt: null, ...NOT_SNOOZED, ...NOT_ASKING, ...bump });
      }
      case 'snooze': {
        // Snooze is for a reminder or a briefing, on the person's tap on the message it just sent (or before it comes)
        if (row.kind !== 'reminder' && row.kind !== 'schedule') return { ok: false as const, status: 409 as const, code: 'wrong_state' as const, error: 'Only a reminder or a briefing can be snoozed' };
        if (row.state !== 'on' && row.state !== 'done') return wrongState(row.state);
        if (cadence.type === 'none') return wrongState(row.state);
        // A repeating one the person marked Done stays done (Reopen is how it comes back); only a delivered one-off comes back by Snooze
        if (row.state === 'done' && cadence.type !== 'once') return wrongState(row.state);
        // One occurrence is snoozed once: a second tap (a double tap, or the same message tapped again) while it is still waiting is the item as
        // it is, never later again. It comes back to being snoozable the moment that occurrence has run.
        if (row.state === 'on' && row.snoozedUntil) return { ok: true as const, item: viewOf(row) };
        // A done one coming back takes its place again, so it keeps to the same limits as a reopen: the Brick on, the goal on, the most
        let zone = row.timeZone;
        if (row.state === 'done') {
          const refused = await comingBackProblem(tx, row, ownerId, limits);
          if (refused) return refused;
          if (row.pausedBy === 'template') {
            const gate = await templateRoutineGate(tx, row.botId, ownerId, row.timeZone);
            if (!gate.ok) return gate;
            zone = gate.timeZone;
          }
        }
        if (cadence.type === 'once') {
          // A one-off that is not due yet moves from the moment it was due (an early or stale tap only ever puts it later, never earlier);
          // a delivered one comes back this much after the tap. It has no recurrence, so it is the one occurrence that moves.
          const from = row.state === 'on' && row.nextDueAt && row.nextDueAt > now ? row.nextDueAt : now;
          const later = new Date(from.getTime() + limits.snooze * MINUTE);
          const moved: Cadence = { type: 'once', at: later.toISOString() };
          return finish({ state: 'on', pausedBy: null, timeZone: zone, doneAt: null, result: null, cadence: moved as unknown as Prisma.InputJsonValue, nextDueAt: later, regularDueAt: null, snoozedUntil: later, computerWaitSince: null, ...(row.state === 'done' ? { failuresInRow: 0, failureTold: false, tellRunId: null } : {}), ...bump });
        }
        // A repeating one moves THIS occurrence, never the recurrence: the next regular one stays where the rule puts it (an hourly task due at
        // 8:00 and snoozed to 8:10 still runs at 9:00 after it). When the snooze would reach that next regular run, the two are one run at the
        // regular time and nothing is snoozed (see snoozePlan).
        // An occurrence that waits for the person's usage (held) is already put off, and its next due time is when the usage is back, not a place
        // on the rule: snoozing it only meets the same wait, so it is the item as it is and the occurrence runs once the usage is back.
        if (row.state === 'on' && row.heldSince !== null) return { ok: true as const, item: viewOf(row) };
        const plan = snoozePlan(cadence, zone, row.nextDueAt, now, limits.snooze);
        if (!plan || !plan.snoozed) return { ok: true as const, item: viewOf(row) };
        // No new revision: snoozing one occurrence changes nothing a run already asked for or running is about (its words, its kind, its rule), so a
        // Run now that waits or is running goes on and reports as it would have. (A one-off moves its own time, which is a change, and does bump.)
        return finish({ state: 'on', pausedBy: null, timeZone: zone, nextDueAt: plan.nextDueAt, regularDueAt: plan.regularDueAt, snoozedUntil: plan.nextDueAt, computerWaitSince: null });
      }
      case 'run': {
        return requestRun(tx, row, ownerId, input.key ?? null, input.onKey, now, roomSettings!, limits);
      }
      case 'change': {
        const change = input.change;
        if (!change || Object.keys(change).length === 0) return { ok: false as const, status: 400 as const, error: 'change says what to change' };
        if (row.state === 'deleted') return wrongState(row.state);
        let timeZone = row.timeZone;
        if (change.timeZone !== undefined) {
          if (!isTimeZone(change.timeZone)) return { ok: false as const, status: 400 as const, error: 'timeZone must be a time zone like Asia/Kuwait' };
          timeZone = ownZone(change.timeZone);
        }
        const nextCadence = change.cadence === undefined ? cadence : readCadence(change.cadence);
        const waitingFor = change.waitingFor === undefined ? row.waitingFor : change.waitingFor;
        const kind = row.kind as ItemKind;
        // A one-off is kept as the instant it means, so a new zone alone moves nothing for it; a time of day or a repeat is read on the zone's clock
        const rescheduled = change.cadence !== undefined || (change.timeZone !== undefined && nextCadence?.type !== 'once');
        if (rescheduled) {
          const problem = cadenceProblem(kind, nextCadence, timeZone, now, limits.shortestRepeat, waitingFor);
          if (problem) return problem;
        } else if (!nextCadence) {
          return { ok: false as const, status: 400 as const, error: 'cadence is not readable' };
        }
        if (nextCadence?.type === 'none' && !waitingFor) return { ok: false as const, status: 422 as const, code: 'needs_wait' as const, error: 'a goal with no timed check says what it waits for (waitingFor)' };
        if (kind === 'watch' && change.condition === null) return { ok: false as const, status: 400 as const, error: 'a watch needs the condition it speaks for' };
        if (kind === 'goal' && change.outcome === null) return { ok: false as const, status: 400 as const, error: 'a goal needs the outcome the person named' };
        const settled = nextCadence as Cadence;
        // A one-off that was claimed has no next due time while its run is in flight. Changing it drops that run (its revision moved), so it is
        // due again now, with its new words: never left on with nothing due
        const due = row.state === 'on' ? (rescheduled ? firstDue(settled, timeZone, now) : (row.nextDueAt ?? (settled.type === 'once' ? now : null))) : null;
        // The yes to use the computer was for this as it was: new words, a new condition or a new outcome ask again, for a goal's checks
        // too. A check the goal set for itself follows the goal, so the Brick rewording one takes nothing back
        const askAgain = !row.parentId && asksSomethingElse(row, change);
        if (askAgain) await tx.brickItem.updateMany({ where: { parentId: row.id }, data: { computer: false, computerWaitSince: null } });
        return finish({
          words: change.words ?? row.words,
          condition: kind === 'watch' && change.condition !== undefined ? change.condition : row.condition,
          outcome: kind === 'goal' && change.outcome !== undefined ? change.outcome : row.outcome,
          ...(askAgain ? { computer: false, computerWaitSince: null } : {}),
          cadence: settled as unknown as Prisma.InputJsonValue,
          timeZone,
          nextDueAt: due,
          // A new time is a new recurrence: a snoozed occurrence of the old one goes with it
          ...(rescheduled ? NOT_SNOOZED : {}),
          waitingFor: settled.type === 'none' ? waitingFor ?? null : null,
          statusLine: change.statusLine === undefined ? row.statusLine : change.statusLine,
          steps: (change.steps ?? row.steps) as Prisma.InputJsonValue,
          // New terms are a new goal as far as its questions go: what was open or kept no longer applies
          ...NOT_ASKING,
          askKept: null,
          ...bump,
        });
      }
      case 'keep': {
        // "Keep going", the person's answer to the question a goal asked: it carries on as it was, and that question is not asked again. Nothing
        // it runs is changed, so no revision moves and a check in flight is not stopped.
        if (row.kind !== 'goal') return { ok: false as const, status: 409 as const, code: 'wrong_state' as const, error: 'Only a goal asks a question' };
        if (row.state !== 'on' && row.state !== 'paused') return wrongState(row.state);
        if (!row.askKind) return { ok: true as const, item: viewOf(row) };
        const kept = [...new Set([...keptKinds(row).filter((one) => one !== FOUND), row.askKind])].join(',');
        // When it was asked stays (or now, when the answer came before the question was confirmed): "once a day" is counted from it
        return finish({ ...NOT_ASKING, askToldAt: row.askToldAt ?? now, askKept: kept });
      }
    }
  });
  // Refused for usage or the runs a day while the Brick's own key is Down (a run on a Down key counts as Universe AI): the key is looked at
  // again, after the transaction since that calls the provider
  if (!answer.ok && (answer.code === 'no_usage' || answer.code === 'no_room' || answer.code === 'runs_a_day')) {
    try {
      const brick = await prisma.bot.findUnique({ where: { id: viaBrickId }, select: { aiProviderRef: true } });
      await recheckKeyOf(brick?.aiProviderRef ?? null, now);
    } catch (error) {
      console.error('[BrickItems] Could not look at the key again:', error instanceof Error ? error.message : 'unknown');
    }
  }
  return answer;
}

/**
 * Deleting a Brick stops every item it has, at once and in the same transaction as the delete: they are paused (not
 * deleted), so the person still sees them, and Undo gives the Brick back without switching any of them on. Items already
 * done stay as they are.
 */
export async function pauseItemsOfDeletedBrick(db: Tx, botId: string): Promise<number> {
  const { count } = await db.brickItem.updateMany({
    where: { botId, state: 'on' },
    data: { state: 'paused', pausedBy: 'brick_deleted', nextDueAt: null, ...NOT_SNOOZED, ...NOT_HELD, revision: { increment: 1 } },
  });
  return count;
}

/** What the room check reads from the settings: read once by a caller that checks many people. */
export interface RoomSettings {
  signedIn: number;
  windowHours: number;
  goalsShare: number;
}

/** Why a goal or check of a person can't use Universe AI now: the whole window is used up, or goals and tasks have used their share of it. */
export type GoalsHold = 'window_full' | 'share_full';

/**
 * A run that holds a place on Universe AI, as `r` with its Brick as `b`: this try was let in on it, or (a run from before tries were
 * marked) it was handed out on it, or its Brick is on it now. A picked reminder does no model work and holds none.
 */
export const holdsOnUniverse = Prisma.sql`r."item_reminder" = false AND (r."universe_attempt" = r."attempts" OR (r."universe_attempt" IS NULL AND r."universe_ai") OR b."ai_provider_ref" = ${UNIVERSE_AI_REF})`;

/** The runs that still hold a place: claimed, their time not over, and no call of their own counted yet since `since`. */
export const placesHeld = (ownerId: string, since: Date, now: Date, ownRunId = '') => Prisma.sql`
      (SELECT count(*) FROM "brick_item_runs" r
        JOIN "brick_items" i ON i."id" = r."item_id"
        JOIN "bots" b ON b."id" = i."bot_id"
        WHERE r."state" = 'claimed' AND r."lease_until" > ${now} AND r."id" <> ${ownRunId}
          AND i."owner_id" = ${ownerId} AND i."kind" <> 'reminder' AND ${holdsOnUniverse}
          AND NOT EXISTS (SELECT 1 FROM "bots_ai_usage" a WHERE a."brick_run_id" = r."id" AND a."channel" = 'task' AND ${countedUsage(ownerId, since)}))
      -- Count a card only after admission, and also once it was stopped with a call still running. Use the actual route,
      -- including an existing fallback to Universe AI, and only this attempt's own usage may release its place.
      + (SELECT count(*) FROM "brick_work_cards" c
          WHERE c."owner_id" = ${ownerId} AND c."held_until" > ${now} AND c."id" <> ${ownRunId}
            AND c."admitted"->(c."attempts"::text)->>'source' IN ('universe-ai', 'provider')
            -- Held until the call it was last let make is reported: one more counted call of this try than it had then
            AND (SELECT count(*) FROM "bots_ai_usage" a WHERE a."brick_run_id" = c."id" AND a."bot_id" = c."to_id"
              AND starts_with(a."report_key", 'w' || c."attempts"::text || '-')
              AND a."channel" = 'task' AND ${countedUsage(ownerId, since)}) <= COALESCE((c."admitted"->>'reported')::int, 0))`;

/** Where a person's goals and tasks stand in the running window: the one calculation that both holds a run and says why on the Usage page. */
export interface GoalsStanding {
  /** A super admin gave extra usage with no personal limit: nothing is held, and no total or share applies. */
  noLimit: boolean;
  /** Replies per window after a personal exception, before any temporary extras. */
  base: number;
  /** A multiple of that amount, plus any explicit replies given on the People page. */
  total: number;
  /** The part of goals and tasks, as a percent of the total (the Limits row), and the steps that comes to. */
  percent: number;
  share: number;
  /** The window that is running; null when none is, and then nothing has been counted. */
  windowStart: Date | null;
  resumesAt: Date | null;
  /** What was counted in the window: replies in chat, steps of goals and tasks, and the places runs still hold. */
  chat: number;
  tasks: number;
  inFlight: number;
  hold: GoalsHold | null;
  /** Their number of replies is none: there is no time it carries on. */
  noUsage?: true;
}

/**
 * Whether the server pays for a run of a Brick on this provider now: it is Universe AI or another of the server's providers, or a
 * personal key that is not the Brick owner's or is gone (the Brick is moved to Universe AI when it next asks), or its owner's own key
 * set to use Universe AI while it is Down, or while no model the Brick may use on it works. The same answer the bot server gets when the run starts (lib/bot-ai-credentials.ts),
 * so usage is checked for whoever will pay.
 */
export async function paidByUniverse(db: Tx | typeof prisma, brick: { aiProviderRef: string | null; ownerId: string | null; aiModel: string | null }): Promise<boolean> {
  return (await payerForClaim(db, brick)).onUniverse;
}

// Read the account and who pays together. A later read while saving the wait could name a different account.
async function payerForClaim(db: Tx | typeof prisma, brick: { aiProviderRef: string | null; ownerId: string | null; aiModel: string | null }) {
  const { aiProviderRef: ref, ownerId: brickOwnerId } = brick;
  if (!ref || ref === UNIVERSE_AI_REF) return { onUniverse: ref === UNIVERSE_AI_REF, ownRef: null };
  const key = await db.botsAiProvider.findUnique({ where: { providerId: ref }, select: { ownerId: true, downSince: true, ifDown: true, model: true, settings: true } });
  if (!key) return { onUniverse: ref.startsWith(OWN_KEY_PREFIX), ownRef: null };
  if (!key.ownerId || key.ownerId !== brickOwnerId) return { onUniverse: true, ownRef: null };
  // A Brick is in no universe, so no lend narrows what it may use
  return { onUniverse: key.ifDown !== 'stop' && (!!key.downSince || noModelWorks(brick, key, null)), ownRef: ref };
}

/** The kinds whose long model ids ("models/…") name the same model as the short one (`writeModelId`). Elsewhere they are two models. */
const LONG_ID_KINDS = AI_KEY_KINDS.filter((info) => info.modelId === 'strip-models-prefix').map((info) => info.kind);

/** A model's name as it may be marked: the one held, and the id its provider is asked with (`isRefusedModel`). */
const markNames = (column: Prisma.Sql) => Prisma.sql`ARRAY[${column}, CASE WHEN m."longIds" THEN regexp_replace(${column}, '^models/', '') ELSE ${column} END]`;

/**
 * The same as `paidByUniverse`, in SQL, for the Brick joined as `b`. `m` is for `noModelWorks` with no lend: the model the Brick wants is
 * marked, and the key's check model, the only other one, is marked, missing or calls no tools. A mark is kept under the id the provider is
 * asked with, so where a provider has a long name for a model too, a Brick holding it is looked for both ways.
 */
export const PAID_BY_UNIVERSE_SQL = Prisma.sql`(b."ai_provider_ref" = ${UNIVERSE_AI_REF}
  OR EXISTS (SELECT 1 FROM "bots_ai_providers" p
    CROSS JOIN LATERAL (SELECT COALESCE(b."ai_model", p."model") AS "wanted", COALESCE(p."settings"::jsonb -> 'refusedModels', '{}'::jsonb) AS "marks",
      p."settings"::jsonb -> 'modelFacts' -> p."model" AS "listed", p."settings"::jsonb ->> 'standIn' AS "stand",
      COALESCE(p."settings"::jsonb ->> 'kind' IN (${Prisma.join(LONG_ID_KINDS)}), false) AS "longIds") m
    WHERE p."provider_id" = b."ai_provider_ref"
      AND (p."owner_id" IS NULL OR p."owner_id" IS DISTINCT FROM b."owner_id" OR (p."if_down" <> 'stop' AND (p."down_since" IS NOT NULL
        OR (jsonb_exists_any(m."marks", ${markNames(Prisma.sql`m."wanted"`)})
          AND (p."model" IS NULL OR jsonb_exists_any(m."marks", ${markNames(Prisma.sql`p."model"`)})
            OR COALESCE(CASE WHEN jsonb_typeof(m."listed") = 'object' THEN m."listed" ->> 'tools' ELSE p."settings"::jsonb -> 'caps' ->> 'tools' END, '') = 'false')
          -- ...nor the model that answered in the check model's place (standInOf), looked at only while that one is marked or missing
          AND (NOT (p."model" IS NULL OR jsonb_exists_any(m."marks", ${markNames(Prisma.sql`p."model"`)}))
            OR m."stand" IS NULL OR jsonb_exists_any(m."marks", ${markNames(Prisma.sql`m."stand"`)})
            OR COALESCE(p."settings"::jsonb -> 'modelFacts' -> m."stand" ->> 'tools', '') = 'false'))))))
  OR (starts_with(COALESCE(b."ai_provider_ref", ''), ${OWN_KEY_PREFIX}) AND NOT EXISTS (SELECT 1 FROM "bots_ai_providers" p WHERE p."provider_id" = b."ai_provider_ref")))`;

const NO_USAGE = 'Your account has no Universe AI usage right now';
/** A picked reminder a bot server was handed and then could no longer send (it was rolled back). */
const NO_SENDER = 'Waiting for a bot server that can send it';
const NO_ROOM = 'There was no room in the usage for goals and tasks';
const NO_HOURS = 'It was outside the hours of the check';

/** The latest scheduled run only, with the same recovery rules as a claim. The outer item is named i. */
export const recoverableRunSql = Prisma.sql`
      SELECT CASE WHEN l."revision" = i."revision" AND l."state" = 'dropped' AND l."error" IN (${NO_USAGE}, ${NO_ROOM}, ${NO_HOURS}) AND l."delivered_event_id" IS NULL AND l."finished_at" IS NOT NULL
          AND (l."attempts" > 1 OR l."lease_until" <= l."finished_at") AND (i."records_cleared_at" IS NULL OR l."claimed_at" > i."records_cleared_at") THEN l."id" END
      FROM "brick_item_runs" l WHERE l."item_id" = i."id" AND l."manual" = false AND l."item_reminder" = false ORDER BY l."claimed_at" DESC LIMIT 1`;

/** A recovery already counted today does not require another daily slot. */
export function alreadyCountedToday(run: { universeAi: boolean; claimedAt: Date } | null, now: Date): boolean {
  return !!run?.universeAi && run.claimedAt.getTime() > now.getTime() - DAY;
}

/** Outside a check's hours: the `failureNoticeAt` that has the retry rule (`retry` ms after it) hand the notice out when they next begin. */
function noticeWaits(cadence: Cadence | null, timeZone: string, now: Date, retry: number): Date | null {
  if (!cadence || !hasHours(cadence) || withinHours(cadence, timeZone, now)) return null;
  const next = firstDue(cadence, timeZone, now);
  return next ? new Date(next.getTime() - retry) : null;
}

/**
 * Where a person's goals and tasks stand. Read only: a check never starts a window. A Brick on its owner's own key uses its key, so
 * what it does is not counted here (unless Universe AI pays for it just now, `paidByUniverse`). The number is the one the person really
 * has, a super admin's exception included, as chat uses it.
 *
 * `ownRunId` asks for a run that was let in before (another try of it): its own place and its own calls are left out of the share
 * goals and tasks have, so it is not held back by itself, but everything still counts against the person's usage as a whole.
 */
export async function goalsStanding(ownerId: string, now: Date = new Date(), db: Tx | typeof prisma = prisma, settings?: RoomSettings, holdOnly = false, ownRunId = ''): Promise<GoalsStanding> {
  // A caller inside a transaction passes it, and the settings it has already read, so nothing here takes another connection from the pool
  const [{ signedIn, windowHours }, { goalsShare }, extra, more] = await Promise.all([
    settings ?? getUniverseAiReplyLimits(),
    settings ?? getBrickLimits(),
    runningExtra(ownerId, now, db),
    extraFor(ownerId, 'replies', now, db),
  ]);
  // Extra usage a super admin gave (game #1999) raises the person's window while it runs, a multiple of the usual or no limit, so goals and
  // tasks and their share rise with it, exactly as chat does: a person with room on their usage bar is never held. With no limit there
  // is no total or share, and what was used is still counted, as it is shown beside the runs
  const noLimit = !!extra?.noLimit;
  const base = noLimit && holdOnly ? 0 : await repliesPerWindowFor(ownerId, signedIn, now, db);
  const total = noLimit ? 0 : base * (extra?.multiplier ?? 1) + more;
  // A person with none has none with or without a window running (`resumesAt` is only when it is looked at again)
  const none = !noLimit && total <= 0;
  const lookAgainAt = new Date(now.getTime() + windowHours * 60 * MINUTE);
  const share = noLimit || none ? 0 : Math.max(1, Math.floor((total * goalsShare) / 100));
  const idle = { noLimit, base, windowStart: null, resumesAt: none ? lookAgainAt : null, chat: 0, tasks: 0, inFlight: 0, hold: none ? ('window_full' as const) : null, ...(none ? { noUsage: true as const } : {}) };
  // With no limit nothing is ever held, so a caller that only asks whether to hold reads no figures: a failed read can't stop such a run
  if (holdOnly && (noLimit || none)) return { total, percent: goalsShare, share, ...idle };
  const window = await db.replyWindow.findUnique({ where: { key: `ua:person:${ownerId}` }, select: { startedAt: true } });
  const ends = window ? new Date(window.startedAt.getTime() + windowHours * 60 * MINUTE) : null;
  // No window, or one that has ended, has nothing counted in it
  if (!window || !ends || ends <= now) return { total, percent: goalsShare, share, ...idle };
  // What was used and what runs still hold are read in ONE statement, so both come from the same snapshot: a call recorded while this reads is
  // either counted as usage or still holds its run's place, never neither. A run still holds its place until a call of its own that is counted
  // here (the same rows the task count takes: a task call, not an error, not a greeting, not on a personal key, inside the window) has been written, so a failed call
  // that is tried again keeps its place, and a call is never counted for one run and subtracted from another. A reminder is fixed text and takes none.
  const rows = await db.$queryRaw<{ counted: bigint; counted_tasks: bigint; own_tasks: bigint; in_flight: bigint }[]>(Prisma.sql`
    SELECT
      (SELECT count(*) FROM "bots_ai_usage" a WHERE ${countedUsage(ownerId, window.startedAt)}) AS counted,
      (SELECT count(*) FROM "bots_ai_usage" a WHERE ${countedUsage(ownerId, window.startedAt)} AND a."channel" = 'task') AS counted_tasks,
      (SELECT count(*) FROM "bots_ai_usage" a WHERE ${countedUsage(ownerId, window.startedAt)} AND a."channel" = 'task' AND a."brick_run_id" = ${ownRunId}) AS own_tasks,
      ${placesHeld(ownerId, window.startedAt, now, ownRunId)} AS in_flight`);
  const counted = Number(rows[0]?.counted ?? 0);
  const tasks = Number(rows[0]?.counted_tasks ?? 0);
  const inFlight = Number(rows[0]?.in_flight ?? 0);
  const byTasks = tasks - Number(rows[0]?.own_tasks ?? 0) + inFlight;
  const hold: GoalsHold | null = noLimit ? null : counted + inFlight >= total ? 'window_full' : byTasks >= share ? 'share_full' : null;
  return { noLimit, base, total, percent: goalsShare, share, windowStart: window.startedAt, resumesAt: none ? lookAgainAt : ends, chat: counted - tasks, tasks, inFlight, hold, ...(none ? { noUsage: true as const } : {}) };
}

/**
 * No room, and until when. `noUsage`: the person's number of replies is none, so there is no time it carries on. `whole`: their replies
 * as a whole are used up, so live chat is held too; without it only the share goals and tasks may use is.
 */
export type GoalsRoom = { ok: true } | { ok: false; resumesAt: Date; noUsage?: true; whole?: true };

/**
 * Whether a watch, briefing or goal of this person may use their Universe AI now (game #2002). A model run on Universe AI is usage of
 * the owner in the same window as their chat, and goals and tasks may use only a share of it (a Limits row), so live chat always keeps
 * room: no while the window is used up, or goals and tasks have used their share. Returns when it carries on. `ownRunId` as for
 * `goalsStanding`.
 */
export async function goalsRoom(ownerId: string, now: Date = new Date(), db: Tx | typeof prisma = prisma, settings?: RoomSettings, ownRunId = ''): Promise<GoalsRoom> {
  const { hold, resumesAt, noUsage } = await goalsStanding(ownerId, now, db, settings, true, ownRunId);
  return hold && resumesAt ? { ok: false, resumesAt, ...(noUsage ? { noUsage } : {}), ...(hold === 'window_full' ? { whole: true as const } : {}) } : { ok: true };
}

/**
 * The usage rows that count against a person's Universe AI window: theirs, on the server's own provider (not a personal key), not a failed
 * call, not a greeting, not a look at an image, inside the window. A run handed out and not finished holds one place until a row like this names it (the bot server
 * names the run on the call); a bot server that does not name the run leaves it holding its place, which can only hold too early, never too late.
 */
export function countedUsage(ownerId: string, since: Date): Prisma.Sql {
  return Prisma.sql`a."talked_person_id" = ${ownerId} AND a."key_owner_id" IS NULL AND a."error" = false AND a."greeting" = false AND a."image_read" = false AND a."timestamp" >= ${since}`;
}

/** Something Brick must tell a person once: their goal or task is waiting for their usage to be back, and when it carries on. */
export interface HeldNotice {
  itemId: string;
  brickId: string;
  userId: string;
  /** The owner's Matrix user id (like @user:domain), the person Brick speaks to; null when they have none, and then nothing can be said. */
  matrixUserId: string | null;
  kind: ItemKind;
  words: string;
  /** The item's own time zone, so the notice can say when it comes back on the person's clock. */
  timeZone: string;
  resumesAt: string;
  /** Names this wait (when it began): the confirm carries it, so a late confirm from an earlier wait marks nothing. */
  waitId: string;
  /** The person has no Universe AI usage at all: nothing says when it carries on, so Brick does not say a time. */
  noUsage?: true;
  /** The figures the card in chat shows (universe-ux #71). Left out when they can't be read: the notice still goes. */
  facts?: HeldFacts;
  /** A goal's own line on how far it got, as its Brick wrote it: the card says it before when it goes on. */
  status?: string;
  /**
   * The time the last notice named has passed and it still waits. `message`: said once more. `card`: no new message, only the card
   * already in the chat (`eventId`) takes the new time.
   */
  again?: 'message' | 'card';
  eventId?: string;
  /**
   * The one message this notice goes out in: the notices handed out together share it, and a notice handed out again keeps it. So when
   * only some of a shared card's confirms arrived, the rest is the same message to the chat and never notifies a second time.
   */
  delivery: string;
}

export interface HeldFacts {
  /** `day_full`: the runs a day are used up, so `used` and `share` count runs. */
  reason: GoalsHold | 'day_full';
  /** AI steps goals and tasks used of their share, and the places runs going now still hold. */
  used: number;
  share: number;
  held: number;
  /** Universe AI replies the person still has for chat in this window. */
  chatLeft: number;
  /** When it can be checked again: after the window's end when the day's runs are used up too. */
  eligibleAt: string;
}

/** What a wait already told `times` times is now: said once more, then only its card changes. */
const againOf = (times: number, eventId: string | null): Pick<HeldNotice, 'again' | 'eventId'> =>
  times === 0 ? {} : times === 1 || !eventId ? { again: 'message' } : { again: 'card', eventId };

/** The runs a day that count for a person, the same rows a claim counts. */
export const countedDayRuns = (ownerId: string, now: Date) => ({ ...UNIVERSE_AI_RUN, state: { not: 'queued' }, NOT: NEVER_RAN, claimedAt: { gt: new Date(now.getTime() - DAY) }, item: { ownerId, kind: { not: 'reminder' } } });

/** At the runs of a day, when one is free again (enough of the counted ones are a day old); null while there is room. */
export async function dayRunFreeAt(ownerId: string, now: Date, runsPerDay: number, db: Tx | typeof prisma = prisma): Promise<Date | null> {
  return (await dailyRuns(ownerId, now, runsPerDay, db)).freeAt;
}

async function dailyRuns(ownerId: string, now: Date, runsPerDay: number, db: Tx | typeof prisma) {
  const where = countedDayRuns(ownerId, now);
  const today = await db.brickItemRun.count({ where });
  if (today < runsPerDay) return { today, freeAt: null };
  const [run] = await db.brickItemRun.findMany({ where, select: { claimedAt: true }, orderBy: { claimedAt: 'asc' }, skip: today - runsPerDay, take: 1 });
  return { today, freeAt: run?.claimedAt ? new Date(run.claimedAt.getTime() + DAY) : null };
}

export function withinCheckHours(cadence: Cadence | null, timeZone: string, at: Date): Date {
  return cadence && hasHours(cadence) && !withinHours(cadence, timeZone, at) ? firstDue(cadence, timeZone, at) ?? at : at;
}

/** What a held notice says in figures, from the same calculation that holds the run; undefined when nothing holds now or it can't be read. */
async function heldFacts(ownerId: string, now: Date, cadence: Cadence | null, timeZone: string): Promise<HeldFacts | undefined> {
  try {
    const [standing, { runsPerDay }] = await Promise.all([goalsStanding(ownerId, now), getBrickLimits()]);
    // With no usage at all the notice says that, and there is no time or share to show
    if (standing.noUsage) return undefined;
    const usageAt = standing.hold ? standing.resumesAt : null;
    const { freeAt, today } = await dailyRuns(ownerId, now, runsPerDay, prisma);
    const later = freeAt && (!usageAt || freeAt > usageAt) ? freeAt : usageAt;
    if (!later) return undefined;
    // With extra usage that has no limit there is no number of replies to name
    const chatLeft = standing.noLimit ? 0 : Math.max(0, standing.total - standing.chat - standing.tasks);
    const eligibleAt = withinCheckHours(cadence, timeZone, later).toISOString();
    if (standing.hold && usageAt) return { reason: standing.hold, used: standing.tasks, share: standing.share, held: standing.inFlight, chatLeft, eligibleAt };
    return { reason: 'day_full', used: today, share: runsPerDay, held: 0, chatLeft, eligibleAt };
  } catch (error) {
    console.error('[BrickItems] Could not read the figures of a held notice:', error instanceof Error ? error.message : 'unknown');
    return undefined;
  }
}

/**
 * Something Brick must tell a person once: a run of theirs was given up without a report (it did not finish in time, on every try), so no
 * report could carry the word. It is handed out again after a while until the bot server confirms it (the same `told` call as a run's own).
 */
export interface FailedNotice {
  runId: string;
  itemId: string;
  brickId: string;
  userId: string;
  matrixUserId: string | null;
  kind: ItemKind;
  words: string;
  timeZone: string;
  /** What went wrong, in a line. */
  error: string;
}

export interface ClaimedRun {
  runId: string;
  itemId: string;
  brickId: string;
  /** The owner as the bot server names people: their game uuid. */
  userId: string;
  /** The owner's Matrix user id (like @user:domain), the person Brick speaks to; null when they have none, and then nothing can be said. */
  matrixUserId: string | null;
  kind: ItemKind;
  words: string;
  condition: string | null;
  outcome: string | null;
  steps: ItemView['steps'];
  statusLine: string | null;
  timeZone: string;
  /** The occurrence this run is for; a late one still says when it was due. For Run now, the moment it was asked for. */
  dueAt: string;
  /** Run now: an extra run the owner asked for. It is never late, and it changes nothing about when the item comes next. */
  manual: boolean;
  revision: number;
  /** A reminder or briefing that comes after an outage: Brick says so in its own words ("I ran the 8:00 check now, 20 minutes late"). */
  late: boolean;
  /** A watch or goal check run after an outage: one fresh check, nothing replayed. */
  fresh: boolean;
  /** The Brick has a computer: `allowed` when its owner turned it on for this item, `not_agreed` when not; null with no computer (and for a reminder). */
  computer: 'allowed' | 'not_agreed' | null;
  /** It was due while the owner had control of the computer, so it waited: Brick says it ran late, and why. */
  waitedComputer: boolean;
  /** 1 for a new run; more when it is handed out again after its lease ran out (same run id, so an outside effect is looked up first). */
  attempt: number;
  /** When the run is given up if it has not reported. */
  leaseUntil: string;
  /** The words this run's message carries somewhere a person can't see, so a run handed out again can find it in the chat before it writes (look for this, then for `deliveredEventId`). */
  marker: string;
  /** Set when the message was sent and the run was handed out again before it finished: do not send it again. */
  deliveredEventId: string | null;
  /** With `deliveredEventId`, when the bot server kept how the run was to be reported (outcome, result, progress, reached): report that, not a plain "said". */
  deliveredReport: DeliveredReport | null;
  /** What this check already raised with its person and when it last looked completely (a reminder has none). See lib/brick-check-records.ts. */
  checkpoint: Checkpoint | null;
  /** A night over the owner's chats: when the last one that worked began, so only what was said since is read. */
  since?: string | null;
  history: CheckHistory | null;
  /** An extra delivery at the time picked for an item. No App reads or model work. */
  itemReminder: boolean;
}

const claimedOf = (run: Prisma.BrickItemRunGetPayload<{ include: typeof RUN_INCLUDE }>): ClaimedRun => {
  const steps = stepsSchema.safeParse(run.item.steps);
  return {
    runId: run.id,
    itemId: run.itemId,
    brickId: run.item.botId,
    userId: run.item.owner.uuid,
    matrixUserId: run.item.owner.matrixChatId,
    kind: run.item.kind as ItemKind,
    words: run.item.words,
    condition: run.item.condition,
    outcome: run.item.outcome,
    steps: steps.success ? steps.data : [],
    statusLine: run.item.statusLine,
    timeZone: run.item.timeZone,
    dueAt: run.dueAt.toISOString(),
    manual: run.manual,
    revision: run.revision,
    late: run.late,
    fresh: run.fresh,
    computer: run.item.kind === 'reminder' || !run.item.bot.computer?.enabled ? null : run.item.computer ? 'allowed' : 'not_agreed',
    waitedComputer: run.waitedComputer,
    attempt: run.attempts,
    leaseUntil: run.leaseUntil.toISOString(),
    marker: `brick-run:${run.id}`,
    deliveredEventId: run.deliveredEventId,
    deliveredReport: handedReport(run),
    checkpoint: null,
    history: null,
    itemReminder: run.itemReminder,
  };
};
const RUN_INCLUDE = { item: { include: { owner: { select: { uuid: true, matrixChatId: true } }, bot: { select: { computer: { select: { enabled: true } } } } } } } as const;

/**
 * Remind me is an extra delivery, not a new schedule. Its source of truth stays on each record until delivery, so Undo,
 * a change, deletion or a failure never leaves a detached timer. Like a fixed reminder it needs no AI or usage.
 * A completed watch may still have a reminder the person explicitly requested after it finished.
 */
async function claimItemReminders(out: ClaimedRun[], now: Date, lease: Date, limit: number, ofKinds: Prisma.Sql) {
  const picks = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT i."id" FROM "brick_items" i
    JOIN "bots" b ON b."id" = i."bot_id"
    JOIN "brick_check_records" r ON r."item_id" = i."id" AND r."owner_id" = i."owner_id" AND r."bot_id" = i."bot_id"
    WHERE r."settlement" = 'remind' AND r."remind_at" <= ${now} AND i."kind" <> 'reminder'
      AND (i."state" = 'on' OR (i."state" = 'done' AND r."settled_at" >= i."done_at"))
      AND (i."parent_id" IS NULL OR EXISTS (SELECT 1 FROM "brick_items" g WHERE g."id" = i."parent_id" AND g."state" = 'on'))
      AND b."enabled" AND b."deleted_at" IS NULL AND b."room_id" IS NULL AND b."owner_id" = i."owner_id"
      AND NOT EXISTS (SELECT 1 FROM "brick_item_runs" running WHERE running."item_id" = i."id" AND running."state" = 'claimed')
      ${ofKinds}
    GROUP BY i."id" ORDER BY MIN(r."remind_at"), i."id" LIMIT ${limit}`);
  for (const { id } of picks) {
    try {
      const run = await prisma.$transaction(async (tx) => {
        const item = await lockedItem(tx, { id });
        if (!item || (item.state !== 'on' && item.state !== 'done')) return null;
        if (item.parentId && !(await goalIsOn(tx, item.parentId))) return null;
        const bot = await tx.bot.findFirst({ where: { id: item.botId, enabled: true, deletedAt: null, roomId: null, ownerId: item.ownerId }, select: { id: true } });
        if (!bot || await tx.brickItemRun.findFirst({ where: { itemId: id, state: 'claimed' }, select: { id: true } })) return null;
        const due = await tx.brickCheckRecord.findFirst({
          where: {
            itemId: id, botId: item.botId, ownerId: item.ownerId, settlement: 'remind', remindAt: { lte: now },
            ...(item.state === 'done' && item.doneAt ? { settledAt: { gte: item.doneAt } } : {}),
          },
          orderBy: { remindAt: 'asc' }, select: { remindAt: true },
        });
        if (!due?.remindAt) return null;
        // A regular occurrence at the exact same instant owns that time, as does a previous failed attempt.
        // Use this poll's timestamp for the extra occurrence in that case, never move the regular schedule.
        const collision = item.nextDueAt?.getTime() === due.remindAt.getTime() ||
          await tx.brickItemRun.findUnique({ where: { itemId_dueAt: { itemId: id, dueAt: due.remindAt } }, select: { id: true } });
        // One given up because the server holding it was rolled back is taken back as it was: its message may have gone out already,
        // and the same run carries the same chat transaction, so it is never said twice. One first handed out before a Forget or an
        // App's disconnect is never taken back: a new one is made from what is still due
        const before = await tx.brickItemRun.findFirst({ where: { itemId: id, revision: item.revision, itemReminder: true, state: 'dropped', error: NO_SENDER, dueAt: { gte: due.remindAt }, ...(item.recordsClearedAt ? { claimedAt: { gt: item.recordsClearedAt } } : {}) }, select: { id: true } });
        if (before) return tx.brickItemRun.update({ where: { id: before.id }, data: { state: 'claimed', error: null, finishedAt: null, claimedAt: now, leaseUntil: lease, attempts: { increment: 1 } }, include: RUN_INCLUDE });
        const dueAt = collision ? now : due.remindAt;
        if (dueAt.getTime() === item.nextDueAt?.getTime()) return null;
        return tx.brickItemRun.create({
          data: { itemId: id, revision: item.revision, dueAt, claimedAt: now, leaseUntil: lease, itemReminder: true, universeAi: false },
          include: RUN_INCLUDE,
        });
      });
      if (run) out.push(claimedOf(run));
    } catch {
      // Unspent references remain due. A failed extra occurrence cannot strand a regular run the caller already claimed.
      console.error('[BrickItems] Could not claim an item reminder');
    }
  }
}

/** A one-off (a single moment, never a goal) has no next time: when its run fails for good it ends, it is never left on with nothing due. */
function endsOnFailure(item: { kind: string; cadence: Prisma.JsonValue }): boolean {
  return item.kind !== 'goal' && readCadence(item.cadence)?.type === 'once';
}
function endedOneOff(now: Date): Prisma.BrickItemUpdateInput {
  return { state: 'done', nextDueAt: null, ...NOT_SNOOZED, doneAt: now, ...NOT_HELD, revision: { increment: 1 } };
}

/** The models a Working key has marked are asked again, as they are when a Brick asks for the key (at most once in five minutes each). */
const askMarked = (key: BotsAiProvider, now: Date) => askRefusedModelsIfDue(key, now, () => checkAndRecord(key, { replaceOnly: true }));

/** Where the last look at the marked keys of waiting items got to: the next carries on after it, so every one is reached in turn. */
let markedCursor = '';

/**
 * A Down key, and a marked model, is looked at again when its Brick next asks for the key (lib/ai-key-health.ts). An item that waits, or is
 * due and held back (the runs a day), asks for nothing, so the keys of those are looked at here, Down ones the longest unchecked first; a
 * check is at most one every five minutes per key.
 */
async function recheckWaitingKeys(now: Date): Promise<void> {
  try {
    const waiting = await prisma.$queryRaw<{ provider_id: string }[]>(Prisma.sql`
      SELECT p."provider_id" FROM "bots_ai_providers" p
      WHERE p."owner_id" IS NOT NULL AND p."down_since" IS NOT NULL AND p."if_down" <> 'stop'
        AND EXISTS (SELECT 1 FROM "bots" b JOIN "brick_items" i ON i."bot_id" = b."id"
          WHERE b."ai_provider_ref" = p."provider_id" AND b."enabled" AND b."deleted_at" IS NULL AND i."state" = 'on' AND i."kind" <> 'reminder' AND (i."held_since" IS NOT NULL OR i."next_due_at" <= ${now}))
      ORDER BY p."health_checked_at" ASC NULLS FIRST LIMIT ${CLAIM_BATCH}`);
    // The checks themselves go on in the background: the poll does not wait for a provider
    if (waiting.length > 0) for (const key of await prisma.botsAiProvider.findMany({ where: { providerId: { in: waiting.map((one) => one.provider_id) } } })) await recheckIfDue(key, now);
    // Nothing in a look at a marked model moves these keys in an order, so they are taken in pages by id, the next look after the last
    const markedAfter = (range: Prisma.Sql, size: number) => prisma.$queryRaw<{ provider_id: string }[]>(Prisma.sql`
      SELECT p."provider_id" FROM "bots_ai_providers" p
      WHERE p."owner_id" IS NOT NULL AND p."down_since" IS NULL AND p."if_down" <> 'stop' AND ${range}
        AND COALESCE(p."settings"::jsonb -> 'refusedModels', '{}'::jsonb) <> '{}'::jsonb
        AND EXISTS (SELECT 1 FROM "bots" b JOIN "brick_items" i ON i."bot_id" = b."id"
          WHERE b."ai_provider_ref" = p."provider_id" AND b."enabled" AND b."deleted_at" IS NULL AND i."state" = 'on' AND i."kind" <> 'reminder' AND (i."held_since" IS NOT NULL OR i."next_due_at" <= ${now}))
      ORDER BY p."provider_id" LIMIT ${size}`);
    const from = markedCursor;
    const marked = await markedAfter(Prisma.sql`p."provider_id" > ${from}`, CLAIM_BATCH);
    // Past the last one it starts over, so keys that fit one page are all looked at every time
    if (from && marked.length < CLAIM_BATCH) marked.push(...(await markedAfter(Prisma.sql`p."provider_id" <= ${from}`, CLAIM_BATCH - marked.length)));
    markedCursor = marked.length === CLAIM_BATCH ? (marked.at(-1)?.provider_id ?? '') : '';
    if (marked.length > 0) for (const key of await prisma.botsAiProvider.findMany({ where: { providerId: { in: marked.map((one) => one.provider_id) } } })) void askMarked(key, now);
  } catch (error) {
    console.error('[BrickItems] Could not look at the keys of waiting items:', error instanceof Error ? error.message : 'unknown');
  }
}

async function recheckKeyOf(ref: string | null, now: Date): Promise<void> {
  if (!ref) return;
  const key = await prisma.botsAiProvider.findFirst({ where: { providerId: ref, ownerId: { not: null }, ifDown: { not: 'stop' } } });
  if (!key) return;
  if (key.downSince) await recheckIfDue(key, now);
  else void askMarked(key, now);
}

/**
 * What the bot server runs now. First the runs it was handed and never reported, whose lease is over: handed out again with
 * the same run id (so a message that went out is found by that id, never written twice), or, after the third try, failed.
 * Then everything that has fallen due, one run each. One item per transaction under a row lock that skips what another
 * server holds, so two asks at the same moment split the work and never share it.
 */
export async function claimDueRuns(now: Date = new Date(), limit = CLAIM_BATCH, kinds?: readonly ItemKind[]): Promise<ClaimedRun[]> {
  return (await claimWork(now, limit, WAITING_PAGE, kinds)).runs;
}

/**
 * A person was given more usage: their waiting goals and tasks are due now, so they never queue behind everyone else's. The claim checks
 * the room again under the person's lock and holds what still has none. Never a reason for the give itself to fail.
 */
export async function wakeWaitingItems(ownerId: string, now: Date = new Date()): Promise<void> {
  try {
    await prisma.brickItem.updateMany({ where: { ownerId, state: 'on', heldSince: { not: null }, nextDueAt: { gt: now } }, data: { nextDueAt: now } });
  } catch (error) {
    console.error('[BrickItems] Could not wake waiting items:', error instanceof Error ? error.message : 'unknown');
  }
}

/**
 * Everything the bot server does next: the runs to run, and the goals and tasks that are now waiting because their person's usage is
 * used up, each to be told once ("held"). A held item is not run: it carries on at the moment the usage is back, with its work saved.
 * `kinds` is what the bot server can run: it is handed nothing else, and nothing else is claimed, handed out again, counted as a try or
 * counted as a failure for it (a watch or goal that nothing tried is never failed). Without `kinds`, every kind.
 */
export async function claimWork(now: Date = new Date(), limit = CLAIM_BATCH, waitingPage = WAITING_PAGE, kinds?: readonly ItemKind[], accepts: BotServerAccepts = ACCEPTS_ALL): Promise<{ runs: ClaimedRun[]; held: HeldNotice[]; failed: FailedNotice[] }> {
  const kindList = kinds ? [...new Set(kinds)] : null;
  // An empty list is "nothing": no run is claimed for it
  if (kindList && kindList.length === 0) return { runs: [], held: [], failed: [] };
  const ofKinds = kindList ? Prisma.sql`AND i."kind" IN (${Prisma.join(kindList)})` : Prisma.empty;
  const limits = await getBrickLimits();
  // Read once: the room check and the window start take these, so neither needs another connection while a transaction is open
  const universe = await getUniverseAiReplyLimits();
  const roomSettings: RoomSettings = { signedIn: universe.signedIn, windowHours: universe.windowHours, goalsShare: limits.goalsShare };
  const lease = new Date(now.getTime() + limits.longestRun * MINUTE);
  const out: ClaimedRun[] = [];
  const held: HeldNotice[] = [];
  const failed: FailedNotice[] = [];
  const noticeRetry = limits.longestRun * MINUTE;
  await recheckWaitingKeys(now);

  // The notices of this ask that go out as one message (one Brick, one person, one kind of telling) share its name
  const deliveries = new Map<string, string>();
  const deliveryFor = (group: string) => deliveries.get(group) ?? deliveries.set(group, randomUUID()).get(group)!;

  // Puts an item to wait until `resumesAt`, inside the caller's transaction and under its locks. Returns the notice that is owed now.
  const holdItem = async (tx: Tx, item: Prisma.BrickItemGetPayload<object>, room: { resumesAt: Date; noUsage?: true }, ownRef: string | null): Promise<HeldNotice | null> => {
    // A missed night is silent. Keep the daily cadence for both usage and run-count waits.
    if (item.kind === 'dream') {
      const cadence = readCadence(item.cadence);
      const nextDueAt = cadence ? nextDue(cadence, item.timeZone, item.nextDueAt ?? now, room.resumesAt > now ? room.resumesAt : now) : null;
      await tx.brickItem.update({ where: { id: item.id }, data: { nextDueAt, ...NOT_HELD } });
      return null;
    }
    const resumesAt = withinCheckHours(readCadence(item.cadence), item.timeZone, room.resumesAt);
    // The notice is owed until the bot server confirms it (markHeldTold); it is handed out now, and handed out again after the
    // retry interval if no confirm came, so an answer that never arrived does not lose it and a quick second ask does not repeat it
    const noUsage = !!room.noUsage;
    // A wait that turned from "used up" (which named a time) to "none", or back, is a new one: what was said no longer holds
    const turned = item.heldSince !== null && item.heldNoUsage !== noUsage;
    const since = turned ? now : (item.heldSince ?? now);
    const times = turned ? 0 : item.heldTimes;
    // The time that was said has passed and it still waits: said once more, and after that only the card in the chat is changed
    const again = !noUsage && !turned && item.heldToldAt !== null && times > 0 && (times === 1 || !!item.heldEventId) && !!item.heldToldUntil && item.heldToldUntil <= now;
    const fresh = turned || again;
    const toldAt = fresh ? null : item.heldToldAt;
    const noticeAt = fresh ? null : item.heldNoticeAt;
    // Words for "none" need a bot server that has them: until one asks, the notice stays owed
    const owed = (!noUsage || accepts.noUsageNotice) && toldAt === null && (noticeAt === null || noticeAt.getTime() <= now.getTime() - noticeRetry);
    const told = againOf(times, item.heldEventId);
    // Kept from the first time it was handed out; a new telling (a new wait, or said once more) is a new message
    const delivery = (!fresh && item.heldDelivery) || deliveryFor(JSON.stringify([item.botId, item.ownerId, noUsage ? item.id : '', told.again ?? '', told.eventId ?? '']));
    // A wait may resume on the original account after it recovers. Rechecking the wait never approves another one.
    await tx.brickItem.update({
      where: { id: item.id },
      data: {
        nextDueAt: resumesAt,
        heldSince: since,
        heldNoUsage: noUsage,
        heldGoOnRef: item.heldSince ? item.heldGoOnRef : ownRef,
        ...(turned ? NEW_WAIT : {}),
        ...(again ? { heldToldAt: null, heldNoticeAt: null, heldToldUntil: null } : {}),
        ...(owed ? { heldNoticeAt: now, heldDelivery: delivery } : {}),
      },
    });
    if (!owed) return null;
    const owner = await tx.user.findUniqueOrThrow({ where: { id: item.ownerId }, select: { uuid: true, matrixChatId: true } });
    return { itemId: item.id, brickId: item.botId, userId: owner.uuid, matrixUserId: owner.matrixChatId, kind: item.kind as ItemKind, words: item.words, timeZone: item.timeZone, resumesAt: resumesAt.toISOString(), waitId: since.toISOString(), ...(noUsage ? { noUsage: true as const } : {}), ...(item.statusLine ? { status: item.statusLine } : {}), ...told, delivery };
  };

  // Runs handed out and never reported
  const lapsed = await prisma.brickItemRun.findMany({ where: { state: 'claimed', leaseUntil: { lte: now }, ...(kindList ? { item: { kind: { in: kindList } } } : {}) }, orderBy: { leaseUntil: 'asc' }, take: limit, select: { id: true, itemId: true } });
  // How much of the batch was worked through: a run dropped or given up counts like one handed out
  let worked = lapsed.length;
  for (const { id, itemId } of lapsed) {
    try {
      const again = await prisma.$transaction(async (tx) => {
        // The item first, then its run: the same order as every other writer (finishRun, the claim below), so a run that is handed out
        // again at the moment its server reports can never wait on each other
        const item = await lockedItem(tx, { id: itemId });
        const locked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "brick_item_runs" WHERE "id" = ${id} AND "state" = 'claimed' AND "lease_until" <= ${now} FOR UPDATE SKIP LOCKED`);
        if (!locked.length) return null;
        const run = await tx.brickItemRun.findUniqueOrThrow({ where: { id }, include: RUN_INCLUDE });
        // Only while the item is still the same and still on: a run for something that changed is dropped, not retried
        // A run the owner asked for (Run now) may also be on an item they paused themselves
        const stillOn = !!item && (!item.recordsClearedAt || run.claimedAt > item.recordsClearedAt) && (item.state === 'on' || (run.itemReminder && item.state === 'done') || (run.manual && manualMayRun(item))) && item.revision === run.revision;
        if (!stillOn) {
          await keepCarried(tx, run, run.item);
          await tx.brickItemRun.update({ where: { id }, data: { state: 'dropped', finishedAt: now } });
          return null;
        }
        // A picked reminder handed to a bot server that has since been rolled back: given up unsent (the reference stays due), so it
        // is never run on a model and never holds up the check's own runs. One already said is handed out, to be reported.
        if (run.itemReminder && !run.deliveredEventId && !accepts.itemReminder) {
          await tx.brickItemRun.update({ where: { id }, data: { state: 'dropped', error: NO_SENDER, finishedAt: now } });
          return null;
        }
        // And only while its Brick is on: a Brick that is off or deleted is not handed anything. A one-off that was claimed has no next
        // time, so it is due again now, and runs once when the Brick is back.
        const bot = await tx.bot.findUnique({ where: { id: run.item.botId }, select: { enabled: true, deletedAt: true, roomId: true, ownerId: true, aiProviderRef: true, aiModel: true } });
        if (!bot?.enabled || bot.deletedAt || bot.roomId !== null || bot.ownerId !== item.ownerId) {
          await keepCarried(tx, run, run.item);
          await tx.brickItemRun.update({ where: { id }, data: { state: 'dropped', finishedAt: now } });
          // (A run that was asked for was extra: the item's own time is not touched)
          if (!run.manual && !run.itemReminder && readCadence(item.cadence)?.type === 'once') await tx.brickItem.update({ where: { id: item.id }, data: { nextDueAt: now } });
          return null;
        }
        // Handing it out again would do the work again: a check that keeps to hours is not started outside them (the next one in hours
        // covers the gap). One the owner asked for, an item reminder, and one whose message already went out (it only needs closing) go on.
        const hours = readCadence(item.cadence);
        if (hours && hasHours(hours) && run.attempts < RUN_TRIES && !run.manual && !run.itemReminder && !run.deliveredEventId && !withinHours(hours, item.timeZone, now)) {
          await keepCarried(tx, run, run.item);
          // Why it was put down is kept: the next check takes it back as this same run, so a message it may have sent is never said twice
          await tx.brickItemRun.update({ where: { id }, data: { state: 'dropped', error: NO_HOURS, finishedAt: now } });
          return null;
        }
        if (run.attempts >= RUN_TRIES) {
          await keepCarried(tx, run, run.item);
          await tx.brickItemRun.update({ where: { id }, data: { state: 'failed', error: 'It did not finish in time', finishedAt: now } });
          // An unspent reminder stays due for a fresh claim. It cannot finish a check or change its cadence.
          if (run.itemReminder) return null;
          // Given up with no report, so no report can say "tell the person": the notice goes out with this call (and again until it is
          // confirmed), told once per row of failures like any other
          const tellAt = item.kind === 'reminder' || item.kind === 'schedule' ? 1 : limits.failuresBeforeTelling;
          const tell = item.kind !== 'dream' && item.failuresInRow + 1 >= tellAt && !item.failureTold;
          // A check that keeps to hours is not spoken about outside them: its notice is picked up when they next begin
          const later = run.manual ? null : noticeWaits(hours, item.timeZone, now, noticeRetry);
          await tx.brickItem.update({ where: { id: run.itemId }, data: { failuresInRow: { increment: 1 }, lastRunAt: now, ...(tell ? { tellRunId: id, failureNoticeAt: later ?? now } : {}), ...(!run.manual && endsOnFailure(item) ? endedOneOff(now) : {}) } });
          if (!tell || later) return null;
          const owner = await tx.user.findUnique({ where: { id: item.ownerId }, select: { uuid: true, matrixChatId: true } });
          return owner ? ({ notice: { runId: id, itemId: item.id, brickId: item.botId, userId: owner.uuid, matrixUserId: owner.matrixChatId, kind: item.kind as ItemKind, words: item.words, timeZone: item.timeZone, error: 'It did not finish in time' } } satisfies { notice: FailedNotice }) : null;
        }
        // Who pays may have changed since it was first handed out (the own key went Down). One not yet said asks the model again, so
        // it is checked like a new one; one already said is only reported, and is handed out as it is.
        let { universeAi, universeAttempt } = run;
        if (!run.itemReminder && item.kind !== 'reminder' && !run.deliveredEventId) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`brick-runs:${item.ownerId}`}))`;
          const onUniverse = await paidByUniverse(tx, bot);
          if (onUniverse) {
            // Another try asks the model again, so the room is checked each time. The runs a day only for one that was not counted in them yet.
            const room = await goalsRoom(item.ownerId, now, tx, roomSettings, id);
            const today = universeAi ? 0 : await tx.brickItemRun.count({ where: { ...UNIVERSE_AI_RUN, state: { not: 'queued' }, NOT: NEVER_RAN, claimedAt: { gt: new Date(now.getTime() - DAY) }, item: { ownerId: item.ownerId, kind: { not: 'reminder' } } } });
            // Its own calls never hold it back from the share, but usage that is spent since it was let in does
            if (!room.ok || today >= limits.runsPerDay) {
              await keepCarried(tx, run, run.item);
              await tx.brickItemRun.update({ where: { id }, data: { state: 'dropped', error: !room.ok && room.noUsage ? NO_USAGE : NO_ROOM, finishedAt: now } });
              // Its item is due again, so it waits with its work saved, as for any check (Brick says so when it is the usage; at the runs a
              // day it only waits). The regular time it was to come next stays where it was.
              if (!run.manual && item.state === 'on' && item.kind !== 'dream') {
                const later = item.nextDueAt && item.nextDueAt > now ? item.nextDueAt : null;
                await tx.brickItem.update({ where: { id: item.id }, data: { nextDueAt: now, ...(later && !item.regularDueAt ? { regularDueAt: later } : {}) } });
              }
              return null;
            }
            await windowStart(`ua:person:${item.ownerId}`, roomSettings.windowHours, now, tx);
            universeAttempt = run.attempts + 1;
          }
          // Once a run has used Universe AI it stays counted, whoever pays for a later try
          universeAi = universeAi || onUniverse;
        }
        return tx.brickItemRun.update({ where: { id }, data: { attempts: { increment: 1 }, leaseUntil: lease, universeAi, universeAttempt }, include: RUN_INCLUDE });
      });
      if (again && 'notice' in again) failed.push(again.notice);
      else if (again) out.push(claimedOf(again));
    } catch (error) {
      // One run that could not be taken (a deadlock Postgres broke, a dropped connection) never discards what is already claimed:
      // it stays claimed and is looked at again by the next ask
      console.error('[BrickItems] Could not hand a run out again:', error instanceof Error ? error.message : 'unknown');
    }
  }

  // Runs the owner asked for (Run now), waiting to be handed to the bot server. Each is made the person's run by the same checks a scheduled
  // one passes (the Brick on, the item as it was asked, the room in their usage, their runs a day, one at a time per person), then handed out
  // with the same lease. One that cannot start is dropped, with why: it never waits for later, so a tap is never run unexpectedly hours after
  // it. Before the scheduled ones, so a person's tap is never behind a full batch.
  const queued = await prisma.brickItemRun.findMany({ where: { state: 'queued', ...(kindList ? { item: { kind: { in: kindList } } } : {}) }, orderBy: [{ claimedAt: 'asc' }, { id: 'asc' }], take: roomLeft(limit, worked), select: { id: true, itemId: true } });
  for (const { id, itemId } of queued) {
    try {
      const claimed = await prisma.$transaction(async (tx) => {
        // The item first, then its run: the same order as every other writer
        const item = await lockedItem(tx, { id: itemId });
        const locked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "brick_item_runs" WHERE "id" = ${id} AND "state" = 'queued' FOR UPDATE SKIP LOCKED`);
        if (!locked.length) return null;
        const run = await tx.brickItemRun.findUniqueOrThrow({ where: { id }, include: RUN_INCLUDE });
        const drop = async (why: string) => {
          worked += 1;
          await tx.brickItemRun.update({ where: { id }, data: { state: 'dropped', error: why, finishedAt: now } });
          return null;
        };
        // Only while the item is the one that was asked: a pause, a change or a delete since the tap stops it
        if (!item || item.revision !== run.revision || !manualMayRun(item)) return drop('It changed before it ran');
        if (item.parentId && !(await goalIsOn(tx, item.parentId))) return drop('Its goal is paused');
        if (now.getTime() - run.claimedAt.getTime() > LATE_GRACE) return drop('It was not taken up in time');
        // One run of an item at a time: a scheduled run of this item that is still running (it fell due after the tap) goes first. This one stays
        // queued and is handed out by a later ask once that run is over, or dropped as not taken up in time.
        const running = await tx.brickItemRun.findFirst({ where: { itemId, id: { not: id }, state: 'claimed', ...(item.kind === 'reminder' ? { leaseUntil: { gt: now } } : { revision: item.revision }) }, select: { id: true } });
        if (running) return null;
        const bot =await tx.bot.findUnique({ where: { id: item.botId }, select: { enabled: true, deletedAt: true, roomId: true, ownerId: true, aiProviderRef: true, aiModel: true } });
        if (!bot?.enabled || bot.deletedAt || bot.roomId !== null || bot.ownerId !== item.ownerId) return drop('Its Brick is switched off');
        let onUniverse = false;
        if (item.kind !== 'reminder') {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`brick-runs:${item.ownerId}`}))`;
          onUniverse = await paidByUniverse(tx, bot);
          const room = onUniverse ? await goalsRoom(item.ownerId, now, tx, roomSettings) : ({ ok: true } as const);
          if (!room.ok) return drop(room.noUsage ? NO_USAGE : NO_ROOM);
          if (onUniverse) {
            const today = await tx.brickItemRun.count({ where: { ...UNIVERSE_AI_RUN, state: { not: 'queued' }, NOT: NEVER_RAN, claimedAt: { gt: new Date(now.getTime() - DAY) }, item: { ownerId: item.ownerId, kind: { not: 'reminder' } } } });
            if (today >= limits.runsPerDay) return drop('The runs a day were used up');
          }
        }
        // It is the person's run now. The item's own time, held wait and state are not touched: it was extra.
        const handed = await tx.brickItemRun.update({ where: { id }, data: { state: 'claimed', claimedAt: now, leaseUntil: lease, attempts: 1, late: false, fresh: false, universeAi: onUniverse, universeAttempt: onUniverse ? 1 : null }, include: RUN_INCLUDE });
        if (onUniverse) await windowStart(`ua:person:${item.ownerId}`, roomSettings.windowHours, now, tx);
        return handed;
      });
      if (claimed) {
        worked += 1;
        out.push(claimedOf(claimed));
      }
    } catch (error) {
      // One that could not be taken (a deadlock Postgres broke, a dropped connection) stays queued and is looked at again by the next ask
      console.error('[BrickItems] Could not hand out a run that was asked for:', error instanceof Error ? error.message : 'unknown');
    }
  }

  // A wait for usage ends before its window does when there is room again: extra usage was given or the allowance went up. A Brick moved to
  // its owner's own key is not such a case: what stopped never goes on by itself on their account (`heldGoOnRef` names the account it may). Such an item is made due now (its work is saved) with its wait marks kept: the claim below checks the room again under
  // the person's lock, clears the marks only for an item it hands a run to, and an item it holds again keeps its wait, so is never announced twice.
  // One ask looks at a bounded number of them, and the next one carries on after the last by id, so one that stays held never keeps a later
  // one from being looked at and a long queue never slows an ask. Who pays is read once for each provider and owner, and the room once for
  // each person. A wait that turned from "used up" to "none", or back, is made due too, so it is held and said anew.
  const roomOf = new Map<string, GoalsRoom>();
  const paidOf = new Map<string, boolean>();
  const dayFullOf = new Map<string, boolean>();
  const cursorOf = kindList?.join(',') ?? '';
  const from = waitingCursor.get(cursorOf) ?? '';
  const pageOf = (range: Prisma.Sql, size: number) => prisma.$queryRaw<{ id: string; owner_id: string; ai_provider_ref: string | null; held_no_usage: boolean; held_go_on_ref: string | null; back_run: string | null; ai_model: string | null }[]>(Prisma.sql`
    SELECT i."id", i."owner_id", b."ai_provider_ref", b."ai_model", i."held_no_usage", i."held_go_on_ref", (
      ${recoverableRunSql}
    ) AS "back_run" FROM "brick_items" i
    JOIN "bots" b ON b."id" = i."bot_id"
    WHERE i."state" = 'on' AND i."held_since" IS NOT NULL AND (i."next_due_at" > ${now} OR i."held_no_usage") AND ${range}
      AND b."enabled" = true AND b."deleted_at" IS NULL AND b."room_id" IS NULL AND b."owner_id" = i."owner_id"
      ${ofKinds}
    ORDER BY i."id" ASC
    LIMIT ${size}`);
  const waiting = await pageOf(Prisma.sql`i."id" > ${from}`, waitingPage);
  // Past the last one it starts over, so a queue that fits one page is looked at whole every time
  if (from && waiting.length < waitingPage) waiting.push(...(await pageOf(Prisma.sql`i."id" <= ${from}`, waitingPage - waiting.length)));
  waitingCursor.set(cursorOf, waiting.length === waitingPage ? (waiting.at(-1)?.id ?? '') : '');
  for (const one of waiting) {
    try {
      const payer = `${one.owner_id}\n${one.ai_provider_ref ?? ''}\n${one.ai_model ?? ''}`;
      if (!paidOf.has(payer)) paidOf.set(payer, await paidByUniverse(prisma, { aiProviderRef: one.ai_provider_ref, ownerId: one.owner_id, aiModel: one.ai_model }));
      let lookAgain = !paidOf.get(payer) && one.held_go_on_ref !== null && one.held_go_on_ref === one.ai_provider_ref;
      if (paidOf.get(payer)) {
        if (!roomOf.has(one.owner_id)) roomOf.set(one.owner_id, await goalsRoom(one.owner_id, now, prisma, roomSettings));
        const room = roomOf.get(one.owner_id)!;
        const usageChanged = (!room.ok && !!room.noUsage) !== one.held_no_usage;
        lookAgain = room.ok || usageChanged;
        // One that will be taken back as its own run has room without counting what that run itself used
        if (!lookAgain && one.back_run) lookAgain = (await goalsRoom(one.owner_id, now, prisma, roomSettings, one.back_run)).ok;
        // A change of reason needs a new notice and a fresh time under the item lock. The daily
        // admission check below still applies, even when we bring the check forward for that update.
        if (lookAgain && !one.back_run && !usageChanged) {
          if (!dayFullOf.has(one.owner_id)) dayFullOf.set(one.owner_id, !!(await dayRunFreeAt(one.owner_id, now, limits.runsPerDay)));
          if (dayFullOf.get(one.owner_id)) lookAgain = false;
        }
      }
      if (lookAgain) await prisma.brickItem.updateMany({ where: { id: one.id, state: 'on', heldSince: { not: null }, nextDueAt: { gt: now } }, data: { nextDueAt: now } });
    } catch (error) {
      console.error('[BrickItems] Could not look again at a waiting item:', error instanceof Error ? error.message : 'unknown');
    }
  }

  // A check that may use the computer and falls due while its owner has control of it waits, and says so when it runs. It is left out of
  // what is due below, so it never takes a place in the batch while it waits.
  const computerHeld = Prisma.sql`i."computer" AND i."kind" <> 'reminder' AND EXISTS (
    SELECT 1 FROM "brick_computers" c WHERE c."bot_id" = i."bot_id" AND c."enabled" AND c."control_state" <> 'agent')`;
  await prisma.$executeRaw(Prisma.sql`
    UPDATE "brick_items" i SET "computer_wait_since" = ${now}
    WHERE i."state" = 'on' AND i."next_due_at" <= ${now} AND i."computer_wait_since" IS NULL AND ${computerHeld}`);

  // What has fallen due. Only an item that is on, whose Brick is on and not deleted and still its owner's
  // The runs a day that count for an item's owner, and whether it goes on as a run of today that is counted already
  const dayRuns = Prisma.sql`(
        SELECT count(*) FROM "brick_item_runs" r JOIN "brick_items" j ON j."id" = r."item_id"
        WHERE j."owner_id" = i."owner_id" AND j."kind" <> 'reminder' AND r."universe_ai" AND r."state" <> 'queued' AND NOT (r."state" = 'dropped' AND r."attempts" = 0) AND r."claimed_at" > ${new Date(now.getTime() - DAY)}
      )`;
  const goesOnAsItsRun = Prisma.sql`EXISTS (
        SELECT 1 FROM (
          SELECT * FROM "brick_item_runs" l WHERE l."item_id" = i."id" AND l."manual" = false AND l."item_reminder" = false
          ORDER BY l."claimed_at" DESC LIMIT 1
        ) back WHERE back."revision" = i."revision" AND back."state" = 'dropped' AND back."universe_ai"
          AND back."error" IN (${NO_USAGE}, ${NO_ROOM}, ${NO_HOURS}) AND back."delivered_event_id" IS NULL AND back."claimed_at" > ${new Date(now.getTime() - DAY)}
          AND back."finished_at" IS NOT NULL AND (back."attempts" > 1 OR back."lease_until" <= back."finished_at")
          AND (i."records_cleared_at" IS NULL OR back."claimed_at" > i."records_cleared_at")
      )`;
  const due = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT i."id" FROM "brick_items" i
    JOIN "bots" b ON b."id" = i."bot_id"
    WHERE i."state" = 'on' AND i."next_due_at" <= ${now}
      AND b."enabled" = true AND b."deleted_at" IS NULL AND b."room_id" IS NULL AND b."owner_id" = i."owner_id"
      ${ofKinds}
      AND NOT (${computerHeld})
      -- One that waits while its Brick is on its owner's own key waits for their word, even once the time it named has passed
      AND (i."held_since" IS NULL OR i."held_go_on_ref" = b."ai_provider_ref" OR COALESCE(${PAID_BY_UNIVERSE_SQL}, false))
      AND (i."kind" = 'reminder' OR NOT EXISTS (
        SELECT 1 FROM "brick_item_runs" busy WHERE busy."item_id" = i."id" AND busy."revision" = i."revision" AND busy."state" = 'claimed'
      ))
      -- A person who is at their runs a day is left out here, so what they hold back never fills the batch ahead of everyone else
      -- (a Brick on its owner's own key is never held back by them, and what it runs is not counted)
      AND (i."kind" = 'reminder' OR NOT COALESCE(${PAID_BY_UNIVERSE_SQL}, false) OR ${dayRuns} < ${limits.runsPerDay}
      -- One whose run of today was refused for usage goes on as that run, which is in the count already. Only as the claim takes a run
      -- back (below): its latest scheduled one, or the item would take a place in the batch and be refused there
      OR ${goesOnAsItsRun})
    ORDER BY i."next_due_at" ASC, i."id" ASC
    LIMIT ${roomLeft(limit, worked)}`);
  for (const { id } of due) {
    let claimed: Prisma.BrickItemRunGetPayload<{ include: typeof RUN_INCLUDE }> | null = null;
    let notice: HeldNotice | null = null;
    try {
      claimed = await prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT i."id" FROM "brick_items" i
          JOIN "bots" b ON b."id" = i."bot_id"
          WHERE i."id" = ${id} AND i."state" = 'on' AND i."next_due_at" <= ${now}
            AND b."enabled" = true AND b."deleted_at" IS NULL AND b."room_id" IS NULL AND b."owner_id" = i."owner_id"
            ${ofKinds}
            -- Asked again here: the owner may have taken the computer since the list was read
            AND NOT (${computerHeld})
          FOR UPDATE OF i SKIP LOCKED`);
        if (!locked.length) return null;
        // A later check cannot use a stale checkpoint while the previous run is delivering, reporting or awaiting recovery.
        // The item stays due until the existing run finishes, including any owner-requested run.
        const item = await tx.brickItem.findUniqueOrThrow({ where: { id } });
        const running = await tx.brickItemRun.findFirst({
          where: { itemId: id, state: 'claimed', ...(item.kind === 'reminder' ? { manual: true, leaseUntil: { gt: now } } : { revision: item.revision }) },
          select: { id: true },
        });
        if (running) return null;
        const dueAt = item.nextDueAt!;
        const cadence = readCadence(item.cadence);
        const behind = now.getTime() - dueAt.getTime();
        const overdue = behind > LATE_GRACE;
        const reminderLike = item.kind === 'reminder' || item.kind === 'schedule';

        // A try that ran out of time and was then refused for usage, or put down outside the check's hours, may have sent its message without saying so: the check is taken back as that
        // same run, so it carries the same chat transaction and is never said twice. A new try, so the old one can no longer report.
        const lost = await tx.brickItemRun.findFirst({ where: { itemId: id, manual: false, itemReminder: false }, orderBy: { claimedAt: 'desc' } });
        const takeBack = lost && lost.state === 'dropped' && lost.revision === item.revision && !lost.deliveredEventId && (lost.error === NO_USAGE || lost.error === NO_ROOM || lost.error === NO_HOURS) && lost.finishedAt && (lost.attempts > 1 || lost.leaseUntil <= lost.finishedAt) && (!item.recordsClearedAt || lost.claimedAt > item.recordsClearedAt) ? lost : null;

        // A check that keeps to hours never starts outside them: one that comes late (an outage, a wait for usage) waits for the next hours,
        // and that run looks over the whole gap. A snooze is the person's own time, so it runs when they said, if taken up then. Looked at
        // before the usage, so nobody is told at night that a check is waiting.
        const windowed = cadence && hasHours(cadence) ? cadence : null;
        if (windowed && !withinHours(windowed, item.timeZone, now) && !(behind <= HOURS_SLACK && item.heldSince === null && (item.snoozedUntil !== null || withinHours(windowed, item.timeZone, dueAt)))) {
          const next = item.regularDueAt && item.regularDueAt.getTime() > now.getTime() ? item.regularDueAt : nextDue(windowed, item.timeZone, item.regularDueAt ?? dueAt, now);
          // A wait already under way goes on while its reason still holds: cleared here, the owner would be told of it a second time
          let waits = false;
          if (item.heldSince !== null) {
            const bot = await tx.bot.findUniqueOrThrow({ where: { id: item.botId }, select: { aiProviderRef: true, ownerId: true, aiModel: true } });
            if (await paidByUniverse(tx, bot)) {
              const room = await goalsRoom(item.ownerId, now, tx, roomSettings, takeBack?.id);
              waits = !room.ok && !!room.noUsage === item.heldNoUsage;
            } else {
              // On an account of theirs they have not said go on for, it keeps waiting for their word
              waits = item.heldGoOnRef !== bot.aiProviderRef;
            }
          }
          // Put off to the next hours, not run: a wait for the computer is still to be said by the run that does happen
          await tx.brickItem.update({ where: { id }, data: { nextDueAt: next, ...UNSNOOZED, ...(waits ? {} : NOT_HELD) } });
          return null;
        }


        // Usage: a watch, briefing or goal that runs on Universe AI uses the owner's usage, inside the share goals and tasks may use. When it
        // is used up the item waits, with its work saved, and is due again the moment it is back; Brick says so once per wait. A reminder
        // is fixed text with no AI: it always comes, and a Brick on its owner's own key never uses the Universe AI bar.
        let onUniverse = false;
        let ownRef: string | null = null;
        if (item.kind !== 'reminder') {
          // The person's lock comes before the usage is read and is held until the run is made: two items of theirs claimed at the same moment
          // are checked one after the other, each seeing the run the other made, so the last place in their room is never given twice
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`brick-runs:${item.ownerId}`}))`;
          const bot = await tx.bot.findUniqueOrThrow({ where: { id: item.botId }, select: { aiProviderRef: true, ownerId: true, aiModel: true } });
          if (bot.ownerId !== item.ownerId) return null;
          ({ onUniverse, ownRef } = await payerForClaim(tx, bot));
          // On an account of theirs they have not said go on for: it keeps waiting for their word
          if (item.heldSince && !onUniverse && item.heldGoOnRef !== bot.aiProviderRef) return null;
          // A run taken back was let in before: its own calls do not count against it, as for any other try of a run
          const room = onUniverse ? await goalsRoom(item.ownerId, now, tx, roomSettings, takeBack?.id) : ({ ok: true } as const);
          if (!room.ok) {
            notice = await holdItem(tx, item, room, ownRef);
            return null;
          }
        }

        // Runs a day: what Universe AI runs for watches, schedules and goals together, per person. A reminder is fixed text with no AI and never uses
        // them, and a Brick on the person's own key is never limited by them.
        const counted = alreadyCountedToday(takeBack, now);
        if (item.kind !== 'reminder' && onUniverse && !counted) {
          const freeAt = await dayRunFreeAt(item.ownerId, now, limits.runsPerDay, tx);
          if (freeAt) {
            notice = await holdItem(tx, item, { resumesAt: freeAt }, ownRef);
            return null;
          }
        }

        if (takeBack) await tx.brickItemRun.update({ where: { id: takeBack.id }, data: { state: 'claimed', error: null, finishedAt: null, claimedAt: now, leaseUntil: lease, attempts: { increment: 1 }, universeAi: takeBack.universeAi || onUniverse, waitedComputer: takeBack.waitedComputer || item.computerWaitSince !== null, ...(onUniverse ? { universeAttempt: takeBack.attempts + 1 } : {}), late: takeBack.late || (reminderLike && now.getTime() - takeBack.dueAt.getTime() > LATE_GRACE), fresh: takeBack.fresh || (!reminderLike && now.getTime() - takeBack.dueAt.getTime() > LATE_GRACE) } });
        // The run, once per item and due time: the unique pair is the backstop under the row lock
        const made = takeBack ? [{ id: takeBack.id }] : await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          INSERT INTO "brick_item_runs" ("id", "item_id", "due_at", "revision", "claimed_at", "lease_until", "late", "fresh", "universe_ai", "universe_attempt", "waited_computer")
          VALUES (${randomUUID()}, ${id}, ${dueAt}, ${item.revision}, ${now}, ${lease}, ${overdue && reminderLike}, ${overdue && !reminderLike}, ${onUniverse}, ${onUniverse ? 1 : null}, ${item.computerWaitSince !== null})
          ON CONFLICT ("item_id", "due_at") DO NOTHING
          RETURNING "id"`);
        // The next one is the first still to come: after an outage everything missed but this one is skipped, never replayed. A snoozed
        // occurrence that is being run now leaves the recurrence where it was (`regularDueAt`): the next regular one is still to come, or,
        // when that too has fallen due meanwhile, the first one after it that is, so it is never run twice and never replayed.
        const next = item.regularDueAt
          ? item.regularDueAt.getTime() > now.getTime()
            ? item.regularDueAt
            : cadence
              ? nextDue(cadence, item.timeZone, item.regularDueAt, now)
              : null
          : cadence
            ? nextDue(cadence, item.timeZone, dueAt, now)
            : null;
        // A run is being made, so nothing is waiting any more, and nothing is snoozed any more
        await tx.brickItem.update({ where: { id }, data: { nextDueAt: next, ...NOT_SNOOZED, ...NOT_HELD } });
        if (!made.length) return null;
        // A run on Universe AI is the person's first use of the window when none is running, exactly as their first chat reply is: it
        // starts the window, so what goals and tasks use is counted in it and held against their share, never left outside any window
        if (onUniverse) await windowStart(`ua:person:${item.ownerId}`, roomSettings.windowHours, now, tx);
        return tx.brickItemRun.findUniqueOrThrow({ where: { id: made[0].id }, include: RUN_INCLUDE });
      });
    } catch (error) {
      // What was decided inside the transaction did not commit, so nothing is handed out for it: the notice is owed still and comes with a later ask
      notice = null;
      console.error('[BrickItems] Could not claim a due item:', error instanceof Error ? error.message : 'unknown');
    }
    if (claimed) out.push(claimedOf(claimed));
    if (notice) held.push(notice);
  }

  // Those the runs a day keep out of the list above wait as any other: they are put to wait until a run is free, and told so
  const spent = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT i."id" FROM "brick_items" i
    JOIN "bots" b ON b."id" = i."bot_id"
    WHERE i."state" = 'on' AND i."kind" <> 'reminder' AND i."next_due_at" <= ${now}
      AND b."enabled" = true AND b."deleted_at" IS NULL AND b."room_id" IS NULL AND b."owner_id" = i."owner_id"
      ${ofKinds}
      AND NOT EXISTS (SELECT 1 FROM "brick_item_runs" busy WHERE busy."item_id" = i."id" AND busy."revision" = i."revision" AND busy."state" = 'claimed')
      AND COALESCE(${PAID_BY_UNIVERSE_SQL}, false) AND ${dayRuns} >= ${limits.runsPerDay} AND NOT ${goesOnAsItsRun}
    ORDER BY i."next_due_at" ASC, i."id" ASC
    LIMIT ${limit}`);
  for (const { id } of spent) {
    try {
      const notice = await prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "brick_items" WHERE "id" = ${id} AND "state" = 'on' AND "next_due_at" <= ${now} FOR UPDATE SKIP LOCKED`);
        if (!locked.length) return null;
        const item = await tx.brickItem.findUniqueOrThrow({ where: { id } });
        // Match the normal claim path after a late poll. The notice is still due when the next window opens.
        const cadence = readCadence(item.cadence);
        const dueAt = item.nextDueAt!;
        if (cadence && hasHours(cadence) && !withinHours(cadence, item.timeZone, now) &&
            !(now.getTime() - dueAt.getTime() <= HOURS_SLACK && item.heldSince === null &&
              (item.snoozedUntil !== null || withinHours(cadence, item.timeZone, dueAt)))) {
          await tx.brickItem.update({ where: { id }, data: { nextDueAt: withinCheckHours(cadence, item.timeZone, now) } });
          return null;
        }
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`brick-runs:${item.ownerId}`}))`;
        // The initial list can be stale by the time we have the person's lock.
        const bot = await tx.bot.findUnique({ where: { id: item.botId }, select: { enabled: true, deletedAt: true, roomId: true, aiProviderRef: true, ownerId: true, aiModel: true } });
        if (!bot?.enabled || bot.deletedAt || bot.roomId !== null || bot.ownerId !== item.ownerId) return null;
        const { onUniverse, ownRef } = await payerForClaim(tx, bot);
        if (!onUniverse) return null;
        const room = await goalsRoom(item.ownerId, now, tx, roomSettings);
        if (!room.ok) return holdItem(tx, item, room, ownRef);
        const freeAt = await dayRunFreeAt(item.ownerId, now, limits.runsPerDay, tx);
        return freeAt ? holdItem(tx, item, { resumesAt: freeAt }, ownRef) : null;
      });
      if (notice) held.push(notice);
    } catch (error) {
      console.error('[BrickItems] Could not put an item to wait for the runs a day:', error instanceof Error ? error.message : 'unknown');
    }
  }

  // Extra occurrences come after regular work. If both are due, one can never replace the other.
  try {
    if (accepts.itemReminder) await claimItemReminders(out, now, lease, limit, ofKinds);
  } catch {
    // The due list itself can be unreadable. The regular claims still have to reach their worker.
    console.error('[BrickItems] Could not load item reminders');
  }

  // A held notice handed out and never confirmed is handed out again once the retry interval is over: the item itself is not due until its
  // usage is back, so it is found here, not above
  // Read a page at a time, oldest wait first: one kept back (outside its check's hours) is not marked, and never keeps a later one from being handed out
  let resent = 0;
  let afterOwed = { since: new Date(0), id: '' };
  // (A caller that looks at no waiting items, a page of 0, is still handed what is owed)
  const owedPage = Math.max(1, waitingPage);
  while (resent < limit) {
    const owing = await prisma.$queryRaw<{ id: string; bot_id: string; owner_id: string; held_since: Date; cadence: unknown; time_zone: string }[]>(Prisma.sql`
      SELECT i."id", i."bot_id", i."owner_id", i."held_since", i."cadence", i."time_zone" FROM "brick_items" i
      JOIN "bots" b ON b."id" = i."bot_id"
      WHERE i."state" = 'on' AND i."held_since" IS NOT NULL AND i."held_told_at" IS NULL AND i."next_due_at" > ${now} AND (i."held_since", i."id") > (${afterOwed.since}, ${afterOwed.id})
        AND (i."held_notice_at" IS NULL OR i."held_notice_at" <= ${new Date(now.getTime() - noticeRetry)})
        AND b."enabled" = true AND b."deleted_at" IS NULL AND b."room_id" IS NULL AND b."owner_id" = i."owner_id"
        -- Left out here, not skipped below, so those this server cannot word never fill the page ahead of the others
        AND (NOT i."held_no_usage" OR ${accepts.noUsageNotice})
        ${ofKinds}
      ORDER BY i."held_since" ASC, i."id" ASC
      LIMIT ${owedPage}`);
    for (const { id, bot_id: botId, owner_id: ownerId, cadence: kept, time_zone: zone } of owing) {
      if (resent >= limit) break;
      // Outside its check's hours: passed over here, so a night of kept-back notices costs no lock each on every ask
      const hours = readCadence(kept);
      if (hours && hasHours(hours) && !withinHours(hours, zone, now)) continue;
      try {
        const notice = await prisma.$transaction(async (tx) => {
          // The Brick is looked at again under a lock held to the end: it may have been switched off, deleted or handed over since it was chosen
          if (!(await holdOwnBrick(tx, botId, ownerId))) return null;
          const locked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
            SELECT i."id" FROM "brick_items" i
            WHERE i."id" = ${id} AND i."state" = 'on' AND i."held_since" IS NOT NULL AND i."held_told_at" IS NULL AND i."next_due_at" > ${now}
              AND (i."held_notice_at" IS NULL OR i."held_notice_at" <= ${new Date(now.getTime() - noticeRetry)})
              AND (NOT i."held_no_usage" OR ${accepts.noUsageNotice})
            FOR UPDATE OF i SKIP LOCKED`);
          if (!locked.length) return null;
          const item = await tx.brickItem.findUniqueOrThrow({ where: { id }, include: { owner: { select: { uuid: true, matrixChatId: true } } } });
          if (!item.heldSince || !item.nextDueAt) return null;
          // A check that keeps to hours is not spoken about outside them: the notice still owed goes out inside them
          const cadence = readCadence(item.cadence);
          if (cadence && hasHours(cadence) && !withinHours(cadence, item.timeZone, now)) return null;
          const told = againOf(item.heldTimes, item.heldEventId);
          const delivery = item.heldDelivery ?? deliveryFor(JSON.stringify([item.botId, item.ownerId, item.heldNoUsage ? item.id : '', told.again ?? '', told.eventId ?? '']));
          await tx.brickItem.update({ where: { id }, data: { heldNoticeAt: now, heldDelivery: delivery } });
          return { itemId: item.id, brickId: item.botId, userId: item.owner.uuid, matrixUserId: item.owner.matrixChatId, kind: item.kind as ItemKind, words: item.words, timeZone: item.timeZone, resumesAt: item.nextDueAt.toISOString(), waitId: item.heldSince.toISOString(), ...(item.heldNoUsage ? { noUsage: true as const } : {}), ...told, delivery } satisfies HeldNotice;
        });
        if (notice) {
          held.push(notice);
          resent++;
        }
      } catch (error) {
        console.error('[BrickItems] Could not hand a held notice out again:', error instanceof Error ? error.message : 'unknown');
      }
    }
    if (owing.length < owedPage) break;
    const last = owing[owing.length - 1];
    afterOwed = { since: last.held_since, id: last.id };
  }

  // Each card's figures, read after every transaction is over so nothing waits for a connection inside one
  for (const notice of held) {
    const item = await prisma.brickItem.findUnique({ where: { id: notice.itemId }, select: { ownerId: true, cadence: true } }).catch(() => null);
    const facts = item?.ownerId ? await heldFacts(item.ownerId, now, readCadence(item.cadence), notice.timeZone) : undefined;
    if (facts) notice.facts = facts;
    // The time this notice names, so that once it has passed a wait that goes on is said again
    await prisma.brickItem
      .updateMany({ where: { id: notice.itemId, heldSince: new Date(notice.waitId) }, data: { heldToldUntil: new Date(facts?.eligibleAt ?? notice.resumesAt) } })
      .catch(() => console.error('[BrickItems] Could not keep the time a held notice names'));
  }

  // A failure notice handed out and never confirmed is handed out again once the retry interval is over. Only the ones this call made up
  // (`failure_notice_at` is set), never a tell a run's own report asked for
  const unTold = await prisma.$queryRaw<{ id: string; tell_run_id: string; bot_id: string; owner_id: string }[]>(Prisma.sql`
    SELECT i."id", i."tell_run_id", i."bot_id", i."owner_id" FROM "brick_items" i
    JOIN "bots" b ON b."id" = i."bot_id"
    WHERE i."state" <> 'deleted' AND i."tell_run_id" IS NOT NULL AND i."failure_told" = false AND i."failure_notice_at" IS NOT NULL AND i."failure_notice_at" <= ${new Date(now.getTime() - noticeRetry)}
      AND b."enabled" = true AND b."deleted_at" IS NULL AND b."room_id" IS NULL AND b."owner_id" = i."owner_id"
      ${ofKinds}
    ORDER BY i."failure_notice_at" ASC, i."id" ASC
    LIMIT ${limit}`);
  for (const { id, tell_run_id: runId, bot_id: botId, owner_id: ownerId } of unTold) {
    try {
      const notice = await prisma.$transaction(async (tx) => {
        // The Brick is looked at again under a lock held to the end: it may have been switched off, deleted or handed over since it was chosen
        if (!(await holdOwnBrick(tx, botId, ownerId))) return null;
        const item = await lockedItem(tx, { id });
        // A deleted item is told of no more (a done one still is: it finished with a failure the person has not been told of)
        if (!item || item.state === 'deleted' || item.botId !== botId || item.ownerId !== ownerId || item.tellRunId !== runId || item.failureTold || !item.failureNoticeAt || item.failureNoticeAt.getTime() > now.getTime() - noticeRetry) return null;
        // Put off to the check's next hours, so it neither goes out now nor holds a place ahead of the others
        const later = noticeWaits(readCadence(item.cadence), item.timeZone, now, noticeRetry);
        if (later) {
          await tx.brickItem.update({ where: { id }, data: { failureNoticeAt: later } });
          return null;
        }
        const [run, owner] = await Promise.all([tx.brickItemRun.findUnique({ where: { id: runId }, select: { error: true } }), tx.user.findUnique({ where: { id: item.ownerId }, select: { uuid: true, matrixChatId: true } })]);
        if (!owner) return null;
        await tx.brickItem.update({ where: { id }, data: { failureNoticeAt: now } });
        return { runId, itemId: item.id, brickId: item.botId, userId: owner.uuid, matrixUserId: owner.matrixChatId, kind: item.kind as ItemKind, words: item.words, timeZone: item.timeZone, error: run?.error ?? 'It did not work' } satisfies FailedNotice;
      });
      if (notice) failed.push(notice);
    } catch (error) {
      console.error('[BrickItems] Could not hand a failure notice out again:', error instanceof Error ? error.message : 'unknown');
    }
  }
  for (const run of out) {
    if (run.kind !== 'dream') continue;
    try {
      const last = await prisma.brickItemRun.findFirst({ where: { itemId: run.itemId, state: 'done', id: { not: run.runId } }, orderBy: { claimedAt: 'desc' }, select: { claimedAt: true } });
      run.since = last?.claimedAt.toISOString() ?? null;
    } catch {
      // Unknown: it reads what the Brick keeps, and the run goes on
      run.since = null;
    }
  }
  // A check is handed what it already raised (never a reminder: it says its fixed words)
  const checks = out.filter((run) => run.kind !== 'reminder');
  if (checks.length > 0) {
    // The runs are already claimed above: a failure reading the records must not lose them (they would sit until the lease lapses). A check
    // that cannot be handed its records runs as it did before, without them.
    try {
      const points = await checkpointsOf(checks.map((run) => run.itemId), prisma, now);
      for (const run of checks) run.checkpoint = points.get(run.itemId) ?? null;
    } catch (error) {
      console.error('[BrickItems] Could not read what the checks already raised:', error instanceof Error ? error.message : 'unknown');
      for (const run of checks) run.checkpoint = null;
    }
    try {
      const histories = await historiesOf(checks.map(({ itemId, runId }) => ({ itemId, runId })));
      for (const run of checks) run.history = histories.get(run.runId) ?? null;
    } catch {
      // History is context, never a condition of handing out a claimed run.
      for (const run of checks) run.history = null;
    }
  }
  return { runs: out, held, failed };
}

export const runReportSchema = z
  .object({
    state: z.enum(['done', 'failed']),
    /** The try the bot server holds (`attempt` of the run it was handed). A report for an older try, after the run was handed out again, is refused. */
    attempt: z.number().int().min(1),
    /** quiet: nothing to say; spoke: it said something; waiting: it needs something and says what. */
    outcome: z.enum(['quiet', 'spoke', 'waiting']).nullish(),
    /** The run in a line, for "Everything Brick did". */
    result: line(1000).transform(hiddenCheckResult).nullish(),
    /** What the run's message was, in a few words, for its row in that list ("Sent you today's plan"). */
    headline: line(120).transform(hiddenCheckResult).nullish(),
    error: line(300).nullish(),
    /** A goal's progress after this run. Applied only while the item is still the revision the run was claimed for. */
    progress: z.object({ statusLine: line(300).nullish(), steps: stepsSchema.optional(), waitingFor: line(300).nullish() }).strict().optional(),
    /** A goal that found the outcome the person named, with the evidence in `result`. It never closes the goal: its person is asked. */
    reached: z.boolean().optional(),
    /** A goal that is not sure it reached its outcome, or whose date has passed, needs to ask its person once: close it, keep going, or change it. */
    ask: z.enum(GOAL_ASKS).optional(),
    /** The question is about something its person was never asked about, so "keep going" to an earlier one does not answer it. */
    askAgain: z.boolean().optional(),
    /** A night over the owner's chats: the short notes it left (universe-ux #135). */
    notes: z.array(z.object({ text: line(NOTE_MAX_CHARS), kind: z.enum(['save', 'open', 'note']), fact: line(NOTE_MAX_CHARS).nullish() }).strict()).max(NOTES_MAX).optional(),
    /** Whether the run saw everything it meant to (every source read, none denied or cut short). Only a complete run moves the "look from here" time. Left out, it counts as not complete. */
    complete: z.boolean().optional(),
    /** What the run's message carried, by the source's own ids (never a subject or words), so the next run leaves it out. */
    raised: raisedSchema.optional(),
    /** What the run saw and left out because it was already told: seen again now, so a thing still open stays on the list the next run is handed. */
    held: raisedSchema.optional(),
    /** Not all of a watch's news fitted its message: speaking does not end it this time, so the next run says the rest. */
    more: z.boolean().optional(),
  })
  .strict()
  .refine((report) => report.reached !== true || (typeof report.result === 'string' && report.result.trim() !== ''), { message: 'a goal that reached its outcome says so with the result', path: ['result'] })
  .refine((report) => report.reached !== true || report.ask === undefined, { message: 'a goal is either done or asking, not both', path: ['ask'] });

export type RunCheck = { ok: true } | { ok: false; reason: 'no_room' | 'changed' | 'paused' | 'done' | 'deleted' | 'off' | 'finished' | 'not_found' | 'stale' | 'expired' };

/**
 * May this run take its next step? Asked by the bot server before every step that reaches outside Universe (a send, a
 * change in an app, paying), not once per run: the answer is no from the moment a change to the item is saved, or its Brick
 * is switched off or deleted, so nothing new starts and anything already sent is reconciled.
 */
export async function checkRun(runId: string, attempt: number, now: Date = new Date(), paidBy?: 'universe'): Promise<RunCheck> {
  const run = await prisma.brickItemRun.findUnique({ where: { id: runId }, include: { item: { include: { bot: { select: { enabled: true, deletedAt: true, ownerId: true, roomId: true } } } } } });
  if (!run) return { ok: false, reason: 'not_found' };
  if (run.state !== 'claimed') return { ok: false, reason: 'finished' };
  // Handed out again to another try: this one stops, so it can never carry on beside the newer one
  if (run.attempts !== attempt) return { ok: false, reason: 'stale' };
  // Past its lease (the longest-run setting) a try has given the run up: it takes no new outside step, whether or not another try has
  // been handed the run yet. Its report is still taken while it is the latest try, so what it already did is on record, never done twice.
  if (run.leaseUntil <= now) return { ok: false, reason: 'expired' };
  const { item } = run;
  // A run the owner asked for on an item they paused themselves may go on: they asked for it. Any other pause stops it, as does a change.
  if (item.state === 'paused' && !(run.manual && manualMayRun(item))) return { ok: false, reason: 'paused' };
  if (item.state === 'done' && !run.itemReminder) return { ok: false, reason: 'done' };
  if (item.state === 'deleted') return { ok: false, reason: 'deleted' };
  if (!item.bot.enabled || item.bot.deletedAt || item.bot.roomId !== null || item.bot.ownerId !== item.ownerId) return { ok: false, reason: 'off' };
  if (item.recordsClearedAt && run.claimedAt <= item.recordsClearedAt) return { ok: false, reason: 'changed' };
  if (run.itemReminder && !run.deliveredEventId) {
    const stillDue = await prisma.brickCheckRecord.findFirst({
      where: { itemId: item.id, ownerId: item.ownerId, botId: item.botId, settlement: 'remind', remindAt: { lte: run.dueAt } },
      select: { id: true },
    });
    if (!stillDue) return { ok: false, reason: 'changed' };
  }
  if (item.revision !== run.revision) return { ok: false, reason: 'changed' };
  // Who pays is settled when the model is reached, not when the run was handed out: an own key that stopped serving in between means
  // Universe AI would pay for a try that was never checked against the person's usage. An earlier try's check does not count for this one
  if (paidBy === 'universe' && run.universeAttempt !== run.attempts && !run.itemReminder && item.kind !== 'reminder' && !run.deliveredEventId) return admitOnUniverse(run.id, attempt, item, now);
  return { ok: true };
}

/** How soon an item whose run could not be admitted late is looked at again. */
const LATE_ADMISSION_RETRY = 5 * MINUTE;

/** The checks a claim makes for a run on Universe AI, for a try handed out as running on its owner's own key: taken on, or dropped. */
async function admitOnUniverse(runId: string, attempt: number, item: { id: string; ownerId: string }, now: Date): Promise<RunCheck> {
  const [limits, universe] = await Promise.all([getBrickLimits(), getUniverseAiReplyLimits()]);
  const settings: RoomSettings = { signedIn: universe.signedIn, windowHours: universe.windowHours, goalsShare: limits.goalsShare };
  const asked = Date.now();
  return prisma.$transaction(async (tx) => {
    // The item, then the person's lock, then the usage: the order every claim takes them in
    const locked = await lockedItem(tx, { id: item.id });
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`brick-runs:${item.ownerId}`}))`;
    const run = await tx.brickItemRun.findUnique({ where: { id: runId } });
    if (!locked || !run || run.state !== 'claimed') return { ok: false as const, reason: 'finished' as const };
    // Looked at again under the lock: it may have been handed out again, or its item changed, while this waited
    if (run.attempts !== attempt) return { ok: false as const, reason: 'stale' as const };
    // The locks may have taken a while: the lease is measured against the time it is now
    if (run.leaseUntil.getTime() <= now.getTime() + (Date.now() - asked)) return { ok: false as const, reason: 'expired' as const };
    if (locked.revision !== run.revision) return { ok: false as const, reason: 'changed' as const };
    if (locked.recordsClearedAt && run.claimedAt <= locked.recordsClearedAt) return { ok: false as const, reason: 'changed' as const };
    // Sent while this waited (the delivery takes the item's lock too): it is only reported now, never dropped
    if (run.universeAttempt === run.attempts || run.deliveredEventId) return { ok: true as const };
    const room = await goalsRoom(item.ownerId, now, tx, settings, runId);
    // A run that used Universe AI on an earlier try is counted in the runs a day already
    const today = run.universeAi ? 0 : await tx.brickItemRun.count({ where: { ...UNIVERSE_AI_RUN, state: { not: 'queued' }, NOT: NEVER_RAN, claimedAt: { gt: new Date(now.getTime() - DAY) }, item: { ownerId: item.ownerId, kind: { not: 'reminder' } } } });
    if (room.ok && today < limits.runsPerDay) {
      await tx.brickItemRun.update({ where: { id: runId }, data: { universeAi: true, universeAttempt: attempt } });
      await windowStart(`ua:person:${item.ownerId}`, settings.windowHours, now, tx);
      return { ok: true as const };
    }
    await tx.brickItemRun.update({ where: { id: runId }, data: { state: 'dropped', error: !room.ok && room.noUsage ? NO_USAGE : NO_ROOM, finishedAt: now } });
    // Its item comes up again shortly, and the claim then holds it and says why, as for any other. A run someone asked for was extra.
    if (!run.manual && locked.state === 'on' && locked.kind !== 'dream') {
      const later = locked.nextDueAt && locked.nextDueAt > now ? locked.nextDueAt : null;
      await tx.brickItem.update({ where: { id: item.id }, data: { nextDueAt: new Date(now.getTime() + LATE_ADMISSION_RETRY), ...(later && !locked.regularDueAt ? { regularDueAt: later } : {}) } });
    }
    return { ok: false as const, reason: 'no_room' as const };
  });
}

export type RunFinished = { ok: true; item: ItemView; applied: boolean; failuresInRow: number; tellPerson: boolean; askPerson: GoalAsk | null } | { ok: false; status: 404 | 409; error: string };

/**
 * The bot server reports how a run went. The run is recorded as reported, always: every run, failed ones too, is in
 * "Everything Brick did" at once. What it means for the item (the next due time, a goal's progress, a watch that spoke, a
 * reminder that was sent) is applied only while the item is still at the revision the run was claimed for; after a pause,
 * a change or a delete it is not (`applied` false). Reported twice, the first report stands.
 */
export async function finishRun(runId: string, report: z.infer<typeof runReportSchema>, now: Date = new Date()): Promise<RunFinished> {
  const limits = await getBrickLimits();
  return prisma.$transaction(async (tx) => {
    const found = await tx.brickItemRun.findUnique({ where: { id: runId }, select: { itemId: true } });
    if (!found) return { ok: false as const, status: 404 as const, error: 'Run not found' };
    const item = await lockedItem(tx, { id: found.itemId });
    const run = await tx.brickItemRun.findUnique({ where: { id: runId } });
    if (!item || !run) return { ok: false as const, status: 404 as const, error: 'Run not found' };
    if (run.state !== 'claimed') return { ok: false as const, status: 409 as const, error: 'This run was already reported' };
    if (run.attempts !== report.attempt) return { ok: false as const, status: 409 as const, error: 'This run was handed out again, so this try can no longer report it' };

    if (report.result) report = { ...report, result: hiddenCheckResult(report.result) };
    // The delivery said more is left. A bot server from before that word drops it when it reports the run again, and the watch would end
    if (!report.more && run.deliveredMore) report = { ...report, more: true };
    // Or only this report says so (the delivery came without its report): kept with the delivery, so a later quiet look can end the watch
    const moreLeft = report.state === 'done' && report.more && !run.deliveredMore && run.deliveredEventId && (report.outcome === 'spoke' || report.outcome === 'waiting') && canKeep(item, run)
      ? { deliveredMore: report.outcome, deliveredReport: run.deliveredReport ?? { outcome: 'waiting', result: report.result ?? 'Said in chat' } }
      : {};
    await tx.brickItemRun.update({
      where: { id: runId },
      data: { ...moreLeft, ...nightNotes(item, run, report), state: report.state, outcome: report.outcome ?? null, result: report.result ?? null, ...(report.headline ? { headline: report.headline } : {}), error: report.state === 'failed' ? report.error ?? 'It did not work' : null, finishedAt: now, complete: !run.itemReminder && report.state === 'done' && report.complete === true && item.revision === run.revision && (report.outcome === 'quiet' || !report.outcome || run.deliveredEventId !== null) },
    });
    await keepCarried(tx, run, item);
    if (run.itemReminder) {
      return { ok: true as const, item: viewOf(item), applied: item.revision === run.revision, failuresInRow: item.failuresInRow, tellPerson: false, askPerson: null };
    }
    // What a finished run saw is kept for the next run of this check, even when the item changed since. What was TOLD was kept when the message was delivered
    // (markDelivered); a finished run is not a sent message
    if (report.state === 'done' && canKeep(item, run) && ((report.raised?.length ?? 0) > 0 || (report.held?.length ?? 0) > 0)) {
      await recordSeen(tx, { id: runId, itemId: item.id, ownerId: item.ownerId, botId: item.botId }, report.raised ?? [], report.held ?? [], now);
    }
    // Whether the item is still what the run was claimed for
    const applied = item.revision === run.revision && (item.state === 'on' || (run.manual && manualMayRun(item)));
    const failuresInRow = report.state === 'failed' ? item.failuresInRow + 1 : 0;
    if (!applied) {
      if (report.ask) await unreadAnswer(tx, runId);
      // The one change since the claim was a pause, and the run it stopped had already done its work: a reminder that was sent, or a watch
      // that spoke. Resume would otherwise start the same moment again (a one-off whose time has passed is due now), so it is Done
      // already, with Reopen. Anything else changed in between (new words, a new time) is meant to run again, and stays as it is.
      const pausedOnly = item.state === 'paused' && item.revision === run.revision + 1;
      const cadenceNow = readCadence(item.cadence);
      // An extra run (Run now) is never the one-off's own occurrence, so it does not end the one-off: only a watch that spoke is done
      const workDone = report.state === 'done' && ((!run.manual && item.kind !== 'goal' && cadenceNow?.type === 'once') || (item.kind === 'watch' && report.outcome === 'spoke' && !report.more));
      if (pausedOnly && workDone) {
        const ended = await tx.brickItem.update({
          where: { id: item.id },
          data: { state: 'done', pausedBy: null, nextDueAt: null, ...NOT_SNOOZED, doneAt: now, lastRunAt: now, result: report.result ?? item.result, ...NOT_HELD, revision: { increment: 1 } },
        });
        return { ok: true as const, item: viewOf(ended), applied: false, failuresInRow: item.failuresInRow, tellPerson: false, askPerson: null };
      }
      return { ok: true as const, item: viewOf(item), applied: false, failuresInRow: item.failuresInRow, tellPerson: false, askPerson: null };
    }

    const kind = item.kind as ItemKind;
    const cadence = readCadence(item.cadence);
    // Told once per row of failures: the first reported failure at or past the number tells if nobody was told yet (a run that was given up
    // without a report counts in the row and tells nothing itself), and a run that works starts the row over
    const tellAt = kind === 'reminder' || kind === 'schedule' ? 1 : limits.failuresBeforeTelling;
    // It is kept as told only when the bot server says it did tell (markTold), so a tell that failed is asked for again with the next failure.
    // A timeout notice still waiting to be confirmed (failureNoticeAt) is kept when a later run's failure takes the tell over: the notice is
    // then retried until confirmed, instead of being forgotten
    // A night that did not work says nothing: it is on record in "Everything Brick did", and the next night tries again
    const tellPerson = kind !== 'dream' && report.state === 'failed' && failuresInRow >= tellAt && !item.failureTold;
    const data: Prisma.BrickItemUpdateInput = { lastRunAt: now, failuresInRow, ...(report.state === 'failed' ? (tellPerson ? { tellRunId: runId, ...(item.failureNoticeAt && !item.failureTold ? {} : { failureNoticeAt: null }) } : {}) : { failureTold: false, tellRunId: null, failureNoticeAt: null }) };
    if (report.progress && kind === 'goal') {
      if (report.progress.statusLine !== undefined) data.statusLine = report.progress.statusLine;
      if (report.progress.steps !== undefined) data.steps = report.progress.steps;
      if (report.progress.waitingFor !== undefined) data.waitingFor = report.progress.waitingFor;
    }
    // A one-off ends with its one run: once it was sent, or when that run failed (it has no next time to come back on, so left on
    // it would sit there forever and count against the person's limit). The failed run stays in "Everything Brick did".
    // A goal is never a one-off: it lasts until its owner says it is done, whatever its first check was.
    // A run that was asked for (Run now) is extra: it never ends a one-off, whose own time still comes
    const oneOffSent = !run.manual && kind !== 'goal' && cadence?.type === 'once' && (report.state === 'done' || report.state === 'failed');
    // A watch speaks only when its condition is met, says so once, then moves to Done (Reopen starts it again). One with news still to
    // tell stays on: what it did say is recorded as told, so its next run says only the rest
    const watchSpoke = kind === 'watch' && report.state === 'done' && report.outcome === 'spoke' && !report.more;
    // Only the owner closes a goal. A bot server's "reached" (from an earlier version, or a report kept from one) is what it found, so it raises
    // the goal's question
    if (report.reached) report = { ...report, ask: 'unsure', askAgain: true };
    // A goal that is not sure, or whose date has passed, asks its person once. One question is open at a time, owed until the bot server
    // confirms it (markAsked) and asked again by a later run only while it is unconfirmed; the same question is never asked again once the
    // person answered "keep going", and later checks add none while one is open (one need is one message).
    let askPerson: GoalAsk | null = null;
    // "Keep going" answers what it was asked about. A check that found the outcome since (`askAgain`) may ask again, once a day at most,
    // also over an earlier question nobody answered: a found outcome is never left unsaid while the goal goes on checking
    const again = report.askAgain && (!item.askToldAt || now.getTime() - item.askToldAt.getTime() >= ASK_AGAIN_MS);
    const kept = keptKinds(item);
    // A found outcome waits out the day since the last question, whatever it is asked as; a plain question only needs a kind not answered yet
    // A read that began before the owner's Forget or an App's disconnect did not see everything the next one will: it asks nothing
    const beforeClear = !!item.recordsClearedAt && run.claimedAt <= item.recordsClearedAt;
    if (kind === 'goal' && report.state === 'done' && !beforeClear && report.ask && (report.askAgain ? again : !kept.includes(report.ask))) {
      // A found question that is still unsaid after a day (its send failed) no longer keeps a plain one back
      const holds = !report.askAgain && kept.includes(FOUND) && !!item.askRunId && now.getTime() - ((await tx.brickItemRun.findUnique({ where: { id: item.askRunId }, select: { finishedAt: true } }))?.finishedAt?.getTime() ?? 0) < FOUND_HOLDS;
      if (!item.askKind || (item.askKind === report.ask && !item.askToldAt && !holds) || (again && !kept.includes(FOUND))) {
        askPerson = report.ask;
        await dropUnsaidQuestion(tx, item);
        const marks = [...kept.filter((one) => one !== FOUND), ...(report.askAgain ? [FOUND] : [])];
        Object.assign(data, { askKind: report.ask, askRunId: runId, askToldAt: null, askKept: marks.join(',') || null });
      }
    }
    if (report.ask && !askPerson) await unreadAnswer(tx, runId);
    // A watch kept on for one more look (its last message left something) ends with a complete look that finds nothing new, unless it
    // waits for their OK. An App that always answers in pages never gives a complete one, so enough quiet looks end it too. Only a message from the watch as it is now counts: reopened or changed, it starts again
    let lookedAgain: string | null = null;
    // What was read before the owner's Forget or an App's disconnect is not carried over one: neither that look nor its message ends the watch
    const clearedAt = item.recordsClearedAt;
    if (kind === 'watch' && report.state === 'done' && report.outcome === 'quiet' && !report.progress?.waitingFor && (!clearedAt || run.claimedAt > clearedAt)) {
      // The watch's own looks only: a reminder picked on it says nothing about its news
      const looks = { itemId: item.id, revision: item.revision, itemReminder: false, ...(clearedAt ? { claimedAt: { gt: clearedAt } } : {}) };
      const said = await tx.brickItemRun.findFirst({ where: { ...looks, id: { not: runId }, deliveredAt: { not: null } }, orderBy: { deliveredAt: 'desc' }, select: { deliveredReport: true, deliveredMore: true, deliveredAt: true } });
      let over = false;
      if (said?.deliveredMore) {
        // Quiet looks count only in a row, this one (already recorded) among them: a check that failed or said something starts them over
        const last = report.complete === true ? [] : await tx.brickItemRun.findMany({ where: { ...looks, state: { in: ['done', 'failed'] }, finishedAt: { gt: said.deliveredAt! } }, orderBy: [{ finishedAt: 'desc' }, { claimedAt: 'desc' }], take: QUIET_LOOKS, select: { state: true, outcome: true } });
        over = report.complete === true || (last.length === QUIET_LOOKS && last.every((one) => one.state === 'done' && one.outcome === 'quiet'));
      }
      lookedAgain = over ? (readDeliveredReport(said!.deliveredReport)?.result ?? null) : null;
    }
    if (oneOffSent || watchSpoke || lookedAgain !== null) {
      // A look that found nothing says nothing of its own: what the watch last said stays
      Object.assign(data, { state: 'done', pausedBy: null, nextDueAt: null, ...NOT_SNOOZED, doneAt: now, result: lookedAgain ?? report.result ?? item.result, ...NOT_HELD, revision: { increment: 1 } });
      await endTaskCards(tx, item.botId, item.id, now);
    }
    const updated = await tx.brickItem.update({ where: { id: item.id }, data });
    // A reminder or a briefing tells the person on the first failure; a watch or a goal after a number of failures in a row that a
    // super admin sets. Told once as it reaches that number, never again for each failure after it.
    return { ok: true as const, item: viewOf(updated), applied: true, failuresInRow, tellPerson, askPerson };
  });
}

/** What a night over the owner's chats left, kept on its run: passwords and keys hidden, and nothing at all when they stopped it or forgot something since it started. */
function nightNotes(item: Pick<ItemRow, 'kind' | 'state' | 'revision' | 'recordsClearedAt'>, run: { claimedAt: Date; revision: number }, report: z.infer<typeof runReportSchema>): { notes?: Prisma.InputJsonValue } {
  if (item.kind !== 'dream' || report.state !== 'done' || !report.notes || item.state !== 'on' || item.revision !== run.revision || (item.recordsClearedAt && run.claimedAt <= item.recordsClearedAt)) return {};
  const notes: NightNote[] = report.notes.map((note) => ({ text: hiddenCheckResult(note.text), kind: note.kind, ...(note.kind === 'save' && note.fact ? { fact: hiddenCheckResult(note.fact) } : {}) }));
  return { notes: notes as unknown as Prisma.InputJsonValue };
}

/** A question thrown away before it was confirmed out told nobody, so its job's ending is still the job's to tell (unless its run said something). */
async function dropUnsaidQuestion(tx: Tx, item: Pick<ItemRow, 'askKind' | 'askRunId' | 'askToldAt'>): Promise<void> {
  if (!item.askKind || !item.askRunId || item.askToldAt) return;
  if (await tx.brickItemRun.count({ where: { id: item.askRunId, deliveredEventId: null } })) await unreadAnswer(tx, item.askRunId);
}

/** A run that asked to put a question and is not to (it is reported before anything is said) says nothing, so its job's ending is still the job's to tell. */
async function unreadAnswer(tx: Tx, runId: string): Promise<void> {
  await tx.computerJob.updateMany({ where: { runId, endToldAt: null }, data: { checkReadAt: null } });
}

function canKeep(item: Pick<ItemRow, 'kind' | 'state' | 'recordsClearedAt'>, run: { claimedAt: Date }) {
  return item.kind !== 'reminder' && item.state !== 'deleted' && (!item.recordsClearedAt || run.claimedAt > item.recordsClearedAt);
}

/**
 * A try that ran out of time was refused for usage and then said it had sent its message: the run is open again, on a new lease, to be
 * reported. Its item no longer waits to be checked for it.
 */
async function reopenSent(tx: Prisma.TransactionClient, runId: string, item: Pick<ItemRow, 'id' | 'state' | 'revision' | 'regularDueAt'>, leaseUntil: Date): Promise<void> {
  const run = await tx.brickItemRun.findUniqueOrThrow({ where: { id: runId }, select: { state: true, error: true, revision: true, manual: true } });
  if (run.state !== 'dropped' || (run.error !== NO_USAGE && run.error !== NO_ROOM && run.error !== NO_HOURS)) return;
  await tx.brickItemRun.update({ where: { id: runId }, data: { state: 'claimed', error: null, finishedAt: null, leaseUntil } });
  if (!run.manual && item.state === 'on' && item.revision === run.revision && item.regularDueAt) {
    await tx.brickItem.update({ where: { id: item.id }, data: { nextDueAt: item.regularDueAt, regularDueAt: null, ...NOT_HELD } });
  }
}

/**
 * The run's message went out: keep where it went, once, right after it was sent and before the run is reported. A run that is
 * handed out again (its server stopped between the send and the report) is given this event id and does not send again. The
 * first one stands; the same id twice is fine; a different one is refused so a second send shows up instead of hiding.
 */
export async function markDelivered(runId: string, eventId: string, now: Date = new Date(), report?: DeliveredReport): Promise<{ ok: true; eventId: string; first: boolean } | { ok: false; status: 404 | 409; error: string }> {
  const found = await prisma.brickItemRun.findUnique({ where: { id: runId }, select: { itemId: true, claimedAt: true } });
  if (!found) return { ok: false, status: 404, error: 'Run not found' };
  const limits = await getBrickLimits();
  // Serialize the report copy with Forget and disconnect, but commit the mark independently of the optional record write.
  const first = await prisma.$transaction(async (tx) => {
    const item = await lockedItem(tx, { id: found.itemId });
    if (!item) return false;
    const carried = report && (item.kind === 'reminder' || canKeep(item, found)) ? deliveredReportSchema.parse(report) : undefined;
    const copy = carried
      ? {
          ...carried,
          ...(carried.raised ? { raised: await grantedEntries(tx, item.botId, carried.raised) } : {}),
          ...(carried.held ? { held: await grantedEntries(tx, item.botId, carried.held) } : {}),
        }
      : carried;
    // `more` has a column of its own (see handedReport). With news left, the saved report says `waiting`, not `spoke`: an Orbit from before
    // the column, handed this run after a rollback, then keeps the watch on instead of marking it Done
    const { more, ...saved } = copy ?? ({} as Partial<DeliveredReport>);
    const moreAs = more === true ? saved.outcome! : null;
    if (moreAs) saved.outcome = 'waiting';
    // The few words go on the run too, not into the kept report: its reader refuses a key it does not know, so an Orbit put back to an
    // earlier release would read the whole report as missing
    delete saved.headline;
    const headline = report?.headline ? hiddenCheckResult(report.headline) : undefined;
    const { count } = await tx.brickItemRun.updateMany({
      where: { id: runId, deliveredEventId: null },
      data: { deliveredEventId: eventId, deliveredAt: now, ...(copy ? { deliveredReport: saved, deliveredMore: moreAs } : {}), ...(headline ? { headline } : {}) },
    });
    if (count > 0) await reopenSent(tx, runId, item, new Date(now.getTime() + limits.longestRun * MINUTE));
    return count > 0;
  });
  if (first && report?.raised?.length) {
    try {
      await prisma.$transaction(async (tx) => {
        const item = await lockedItem(tx, { id: found.itemId });
        if (!item || !canKeep(item, found)) return;
        await recordTold(tx, { id: runId, itemId: item.id, ownerId: item.ownerId, botId: item.botId }, report.raised!, now);
      });
    } catch (error) {
      // The committed delivery mark is authoritative. finishRun and recovery replay what it carried.
      console.error('[BrickItems] Could not keep what a delivered message carried:', error instanceof Error ? error.message : 'unknown');
    }
  }
  if (first) return { ok: true, eventId, first: true };
  const kept = await prisma.brickItemRun.findUniqueOrThrow({ where: { id: runId }, select: { deliveredEventId: true } });
  return kept.deliveredEventId === eventId ? { ok: true, eventId, first: false } : { ok: false, status: 409, error: 'This run already sent a message' };
}

/**
 * The bot server told the person about a row of failures (the run's `tellPerson` was true): keep that it was told, so the next
 * failure in the same row does not tell again. Called only after the tell went through; if it never comes, the next failure asks for
 * the tell again, so a tell that failed is never lost. Only the run that was asked to tell can confirm it, so a late call never marks a newer row of failures.
 */
export async function markTold(runId: string, eventId?: string): Promise<{ ok: true; told: boolean } | { ok: false; status: 404; error: string }> {
  const run = await prisma.brickItemRun.findUnique({ where: { id: runId }, select: { itemId: true } });
  if (!run) return { ok: false, status: 404, error: 'Run not found' };
  // Where the message went is kept on the run, apart from `deliveredEventId`: that one is what the check last said, and a failure is not that.
  // A call that names no message proves no message: the bot server also makes it for a person it could never say this to
  if (eventId) await prisma.brickItemRun.updateMany({ where: { id: runId, toldEventId: null }, data: { toldEventId: eventId } });
  // Only the run that was asked to tell, and only while its row of failures is still the item's: a late confirmation from a row that has
  // since started over (a run worked, or the item was reopened) matches nothing and marks nothing
  const { count } = await prisma.brickItem.updateMany({ where: { id: run.itemId, tellRunId: runId, failureTold: false }, data: { failureTold: true, tellRunId: null } });
  return { ok: true, told: count > 0 };
}

/**
 * The bot server asked the person the goal's one question (the run's report said `askPerson`): keep that it did, so no later check asks it
 * again. Called only after it was asked; if it never comes, the next run that asks the same question is told to ask it again, so a question
 * that failed to go out is never lost. Only the run that was asked to ask, and only while that question is still open.
 */
export async function markAsked(runId: string): Promise<{ ok: true; asked: boolean } | { ok: false; status: 404; error: string }> {
  const run = await prisma.brickItemRun.findUnique({ where: { id: runId }, select: { itemId: true } });
  if (!run) return { ok: false, status: 404, error: 'Run not found' };
  const { count } = await prisma.brickItem.updateMany({ where: { id: run.itemId, askRunId: runId, askKind: { not: null }, askToldAt: null }, data: { askToldAt: new Date() } });
  return { ok: true, asked: count > 0 };
}

export const toldSchema = z.object({ eventId: z.string().trim().min(1).max(255).optional() });

export const heldToldSchema = z.object({ waitId: z.string().trim().min(1).max(64), eventId: z.string().trim().min(1).max(255).optional(), delivery: z.string().trim().min(1).max(64).optional() }).strict();

/**
 * The bot server said, to the person, that their goal or task is waiting (a `held` notice from the due call). Call it only after it was
 * said: a notice that is never confirmed is handed out again by a later due call. Only the wait it names is marked, so a late
 * confirm from an earlier wait, or for an item that has since carried on, marks nothing. One wait can be told more than once, so a
 * confirm that names its message (`delivery`) marks only that telling. Answers whether it was kept.
 */
export async function markHeldTold(itemId: string, waitId: string, eventId?: string, delivery?: string): Promise<{ ok: true; told: boolean } | { ok: false; status: 404; error: string }> {
  const since = new Date(waitId);
  const item = await prisma.brickItem.findUnique({ where: { id: itemId }, select: { id: true } });
  if (!item) return { ok: false, status: 404, error: 'Item not found' };
  if (Number.isNaN(since.getTime())) return { ok: true, told: false };
  const { count } = await prisma.brickItem.updateMany({ where: { id: itemId, heldSince: since, heldToldAt: null, ...(delivery ? { heldDelivery: delivery } : {}) }, data: { heldToldAt: new Date(), heldTimes: { increment: 1 }, ...(eventId ? { heldEventId: eventId } : {}) } });
  return { ok: true, told: count > 0 };
}

/** How a run that said something was to be reported, kept with the delivery: the report's own parts, without the try (the run may be handed out again as another one). */
export const deliveredReportSchema = z
  .object({
    outcome: z.enum(['spoke', 'waiting']),
    result: line(1000).transform(hiddenCheckResult),
    headline: line(120).transform(hiddenCheckResult).optional(),
    progress: z.object({ statusLine: line(300).nullish(), steps: stepsSchema.optional(), waitingFor: line(300).nullish() }).strict().optional(),
    reached: z.boolean().optional(),
    /** What the delivered message carried, by the source's ids: these are the things the person was told. */
    raised: raisedSchema.optional(),
    /** What the run saw and left out because its person was already told that very state, and whether it looked at everything: a run handed out again after a restart reports them whole. */
    held: raisedSchema.optional(),
    complete: z.boolean().optional(),
    more: z.boolean().optional(),
  })
  .strict();
export type DeliveredReport = z.infer<typeof deliveredReportSchema>;

/** What was kept, or null when nothing was or it no longer reads (a report never fails because of it). */
function readDeliveredReport(value: Prisma.JsonValue | null | undefined): DeliveredReport | null {
  const read = deliveredReportSchema.safeParse(value);
  return read.success ? read.data : null;
}

/** The saved report as the bot server is handed it, with what is kept beside it: the news left and the run's few words. */
function handedReport(run: { deliveredReport: Prisma.JsonValue | null; deliveredMore: string | null; headline: string | null }): DeliveredReport | null {
  const kept = readDeliveredReport(run.deliveredReport);
  const read = kept && run.headline ? { ...kept, headline: run.headline } : kept;
  // The column holds the report's own outcome
  return read && run.deliveredMore ? { ...read, outcome: run.deliveredMore === 'spoke' ? 'spoke' : 'waiting', more: true } : read;
}

/**
 * A run that went out (its message was delivered) and now ends some other way (reported, dropped, given up): what the message carried is TOLD, kept
 * again here if it could not be kept when the message went out. The same facts again change nothing, and older facts never replace newer ones.
 */
async function keepCarried(tx: Prisma.TransactionClient, run: { id: string; claimedAt: Date; deliveredEventId: string | null; deliveredAt: Date | null; deliveredReport: Prisma.JsonValue | null }, item: Pick<ItemRow, 'id' | 'kind' | 'state' | 'ownerId' | 'botId' | 'recordsClearedAt'>): Promise<void> {
  if (!run.deliveredEventId || !run.deliveredAt || !canKeep(item, run)) return;
  const carried = readDeliveredReport(run.deliveredReport)?.raised;
  if (carried && carried.length > 0) await recordTold(tx, { id: run.id, itemId: item.id, ownerId: item.ownerId, botId: item.botId }, carried, run.deliveredAt);
}

export const deliveredSchema = z.object({ eventId: z.string().trim().min(1).max(255), report: deliveredReportSchema.optional() }).strict();

/** The run, when it is one of this Brick's goals' or tasks' runs; null when it is not, or when it cannot be looked up (the books are never a reason a report fails). */
export async function runOfBrick(botId: string, runId: string | null | undefined): Promise<string | null> {
  if (!runId) return null;
  try {
    const run = await prisma.brickItemRun.findFirst({ where: { id: runId, item: { botId } }, select: { id: true } });
    return run?.id ?? null;
  } catch (error) {
    console.error('[Meter] Could not check a run:', error instanceof Error ? error.message : 'unknown');
    return null;
  }
}

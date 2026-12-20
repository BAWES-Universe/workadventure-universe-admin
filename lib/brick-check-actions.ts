import type { BrickCheckRecord, Prisma } from '@prisma/client';
import { z } from 'zod';
import { taskConversationKey } from '@/lib/bot-actions';
import { clearCheckReferences, dropOldItemReminders } from '@/lib/brick-check-clear';
import { hiddenCheckResult, MAX_HANDED_RECORDS, MAX_RECORDS_PER_CHECK } from '@/lib/brick-check-records';
import { goalIsOn, holdOwnBrick, lockedItem } from '@/lib/brick-items';
import { ownerAskingThrough } from '@/lib/brick-make';
import { prisma } from '@/lib/db';

const target = z.object({ runId: z.string().uuid(), recordId: z.string().uuid(), version: z.number().int().positive() });
// The action id the person saw, including null on a new item. In particular, a retried Undo cannot undo a second action.
const choice = target.extend({
  lastActionId: z.string().uuid().nullable(),
  action: z.enum(['got_it', 'done', 'remind', 'undo']),
  remindAt: z.string().datetime({ offset: true }).optional(),
}).strict();
const timed = (input: z.infer<typeof choice>) => (input.action === 'remind') === (input.remindAt !== undefined);
const userId = z.string().trim().min(1).max(320); // Same authenticated identity as the other owner task tools.
export const tapSchema = choice.refine(timed);
export const wordsSchema = choice.extend({ userId }).refine(timed);
export const forgetSchema = z.union([z.object({ userId }).strict(), target.extend({ userId }).strict()]);
type Actor = { via: 'tap' | 'words'; userId: string; botId: string };
type Tx = Prisma.TransactionClient;
const missing = { ok: false, status: 404, error: 'Check item not found' } as const;
const stale = { ok: false, status: 409, error: 'This item has changed' } as const;
const delivered = { deliveredAt: { not: null }, deliveredEventId: { not: null } };
const newest = [{ deliveredAt: 'desc' as const }, { id: 'desc' as const }];
const checkScope = (ownerId: string, botId: string) => ({
  ownerId, botId, state: { not: 'deleted' }, kind: { not: 'reminder' },
  bot: { ownerId, roomId: null, deletedAt: null },
});

type Delivery = { id: string; itemId: string; deliveredEventId: string | null; deliveredReport: Prisma.JsonValue };
function reportOf(run: Delivery) {
  const report = run.deliveredReport;
  return report && typeof report === 'object' && !Array.isArray(report) ? report : {};
}
function entries(run: Delivery) {
  const { raised } = reportOf(run);
  return Array.isArray(raised) ? raised : [];
}

/** Only a record of this very delivery can be acted on. No App id, sender, subject, state word or message goes to the screen. */
function view(row: BrickCheckRecord, run: Delivery) {
  if (!row.toldAt || !run.deliveredEventId || row.itemId !== run.itemId || row.toldRunId !== run.id || row.state !== row.toldState) return null;
  // Rows created before item lines had no index. Match only a reference the delivery actually carried.
  const matches = (entry: Prisma.JsonValue) =>
    entry && typeof entry === 'object' && !Array.isArray(entry) && entry.source === row.source && entry.ref === row.ref && (entry.state ?? 'seen') === row.state;
  const raised = entries(run);
  const index = row.toldIndex != null && matches(raised[row.toldIndex]) ? row.toldIndex : raised.findIndex(matches);
  if (index < 0) return null;
  return {
    id: row.id, version: row.version, toldRunId: run.id, toldEventId: run.deliveredEventId, toldAt: row.toldAt.toISOString(),
    index, settlement: row.settlement, since: (row.settledAt ?? row.toldAt).toISOString(),
    remindAt: row.remindAt?.toISOString() ?? null, canUndo: row.undoId !== null, lastActionId: row.lastActionId,
  };
}

/** One owner's list. Read both halves together, including when the check has finished. */
export async function checkPage(ownerId: string, botId: string, itemId: string) {
  const check = await prisma.brickItem.findFirst({
    where: { id: itemId, ...checkScope(ownerId, botId) },
    select: { records: {
      where: { ownerId, botId, toldRunId: { not: null } }, orderBy: [{ toldAt: 'desc' }, { id: 'desc' }], take: MAX_RECORDS_PER_CHECK,
    } },
  });
  if (!check) return missing;
  const runs = await prisma.brickItemRun.findMany({
    where: { itemId, item: checkScope(ownerId, botId), id: { in: check.records.flatMap((row) => row.toldRunId ? [row.toldRunId] : []) }, ...delivered },
    select: { id: true, itemId: true, deliveredEventId: true, deliveredReport: true },
  });
  const byId = new Map(runs.map((run) => [run.id, run]));
  const records = check.records.flatMap((row) => {
    const run = byId.get(row.toldRunId!);
    const record = run && view(row, run);
    return record ? [record] : [];
  });
  return { ok: true, records } as const;
}

// Reuse the existing technical handoff bound, also the page size in brick-item-screens. An exact reply is independent of that page.
const RECENT_DELIVERIES = MAX_HANDED_RECORDS;

/** The list identifies deliveries. Only an exact lookup can return the stored (possibly cut) fallback for that message. */
export async function deliveredChecks(botId: string, person: string, lookup: { eventId?: string; runId?: string }) {
  const ownerId = await ownerAskingThrough(botId, person);
  if (!ownerId) return missing;
  const exact = Boolean(lookup.eventId || lookup.runId);
  const runs = await prisma.brickItemRun.findMany({
    where: {
      item: checkScope(ownerId, botId), ...delivered,
      ...(lookup.eventId ? { deliveredEventId: lookup.eventId } : {}),
      ...(lookup.runId ? { id: lookup.runId } : {}),
    },
    orderBy: newest, take: exact ? 1 : RECENT_DELIVERIES,
    select: {
      id: true, itemId: true, deliveredAt: true, deliveredEventId: true, deliveredReport: true, result: true, revision: true, claimedAt: true,
      item: { select: { words: true, kind: true, state: true, revision: true, recordsClearedAt: true,
        runs: { where: delivered, orderBy: newest, take: 1, select: { id: true } },
      } },
    },
  });
  const [records, waiting] = await Promise.all([
    prisma.brickCheckRecord.findMany({ where: { ownerId, botId, toldRunId: { in: runs.map((run) => run.id) } } }),
    prisma.botActionRequest.findMany({
      where: { botId, conversationKey: { in: runs.map((run) => taskConversationKey(run.itemId)) }, status: 'waiting', reviewExpiresAt: { gt: new Date() } },
      select: { conversationKey: true },
    }),
  ]);
  const pending = new Set(waiting.map((row) => row.conversationKey));
  const messages = runs.map((run) => {
    const remembered = !run.item.recordsClearedAt || run.claimedAt > run.item.recordsClearedAt;
    const fallback = reportOf(run).result ?? run.result;
    return {
      runId: run.id, itemId: run.itemId, words: hiddenCheckResult(run.item.words), kind: run.item.kind,
      deliveredEventId: run.deliveredEventId!, deliveredAt: run.deliveredAt!.toISOString(),
      result: remembered && exact && typeof fallback === 'string' ? hiddenCheckResult(fallback) : null,
      current: remembered && run.item.state === 'on' && run.item.revision === run.revision && run.item.runs[0]?.id === run.id,
      pendingApproval: pending.has(taskConversationKey(run.itemId)),
      raisedCount: entries(run).length,
      records: records.flatMap((row) => {
        const record = view(row, run);
        return record ? [record] : [];
      }).sort((a, b) => a.index - b.index),
    };
  });
  return { ok: true, messages } as const;
}

async function currentRecord(tx: Tx, ownerId: string, botId: string, itemId: string, input: z.infer<typeof target>) {
  const row = await tx.brickCheckRecord.findFirst({
    where: { id: input.recordId, ownerId, botId, itemId, toldRunId: input.runId, version: input.version },
  });
  if (!row) return null;
  const run = await tx.brickItemRun.findFirst({
    where: { id: row.toldRunId!, itemId, ...delivered }, select: { id: true, itemId: true, deliveredEventId: true, deliveredReport: true },
  });
  return run && view(row, run) ? { row, run } : null;
}

/** The session authenticates a tap. The service authenticates the owner speaking to this Brick in their own chat. */
export async function changeCheckRecord(actor: Actor, itemId: string, input: z.infer<typeof tapSchema>) {
  const { botId, via } = actor;
  const ownerId = via === 'tap' ? actor.userId : await ownerAskingThrough(botId, actor.userId);
  if (!ownerId) return missing;
  return prisma.$transaction(async (tx) => {
    if (!(await holdOwnBrick(tx, botId, ownerId))) return missing;
    const item = await lockedItem(tx, { ownerId, botId, id: itemId });
    if (!item || item.kind === 'reminder' || item.state === 'deleted') return missing;
    const match = await currentRecord(tx, ownerId, botId, itemId, input);
    if (!match) return missing;
    const { row, run } = match;
    if (input.lastActionId !== row.lastActionId) return stale;
    const at = new Date();
    const remindAt = input.remindAt ? new Date(input.remindAt) : null;
    if (remindAt && !(remindAt > at)) return { ok: false, status: 400, error: 'Choose a future date and time' } as const;
    // A reminder is only ever delivered while the goal this check belongs to is on, so one for a finished or paused goal is refused, never saved and left due.
    if (input.action === 'remind' && item.parentId && !(await goalIsOn(tx, item.parentId))) return stale;

    // Actions form a stack per version (`undoId` is its top). Undo itself is audited and restores both the old time and the previous Undo target.
    // `lastActionId` is the newest action of any kind, an Undo too, so a request made before an Undo is stale after it.
    const undo = input.action === 'undo' && row.undoId
      ? await tx.brickCheckAction.findFirst({ where: { id: row.undoId, recordId: row.id, version: row.version, undoneAt: null } })
      : null;
    if (input.action === 'undo' && !undo) return stale;
    if (undo) await tx.brickCheckAction.update({ where: { id: undo.id }, data: { undoneAt: at } });
    const saved = await tx.brickCheckAction.create({
      data: {
        recordId: row.id, version: row.version, actorId: ownerId, via, action: input.action, at, remindAt, runId: run.id,
        previousId: row.undoId, previous: row.settlement, previousAt: row.settledAt, previousRemindAt: row.remindAt,
      },
    });
    const changed = await tx.brickCheckRecord.update({
      where: { id: row.id },
      data: undo
        ? { settlement: undo.previous, settledAt: undo.previousAt, remindAt: undo.previousRemindAt, undoId: undo.previousId, lastActionId: saved.id }
        : { settlement: input.action, settledAt: at, remindAt, undoId: saved.id, lastActionId: saved.id },
    });
    await dropOldItemReminders(tx, itemId, at, row.remindAt);
    return { ok: true, record: view(changed, run)! } as const;
  });
}

/** No source supplied by a model. Resolve it from the delivered item inside the same transaction, or clear the whole check. */
export async function forgetCheckRecords(botId: string, itemId: string, input: z.infer<typeof forgetSchema>) {
  const ownerId = await ownerAskingThrough(botId, input.userId);
  if (!ownerId) return missing;
  return prisma.$transaction(async (tx) => {
    if (!(await holdOwnBrick(tx, botId, ownerId))) return missing;
    const item = await lockedItem(tx, { ownerId, botId, id: itemId });
    if (!item || item.kind === 'reminder' || item.state === 'deleted') return missing;
    if ('recordId' in input) {
      const match = await currentRecord(tx, ownerId, botId, itemId, input);
      if (!match) return missing;
      await clearCheckReferences(tx, itemId, match.row.source);
    } else {
      await clearCheckReferences(tx, itemId);
    }
    return { ok: true, forgotten: true } as const;
  });
}

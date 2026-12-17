import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { hasSecretShape } from '@/lib/computer-redact';
import { redactCredentialMaterial } from '@/lib/mcp/test-result';

/**
 * What a check has already raised with its person (mock "tell once" 6 Dec, step 2).
 *
 * One row per thing, by the source's own stable id (a message id, an invoice id): never its subject, its words or a link. A check is handed
 * what it already told so the next run leaves it out, and it says so when the thing CHANGED (a failed payment that was paid). Three facts are
 * kept apart on purpose: what the check saw (`state`), what the person was TOLD (`toldState`, `toldAt`, set only once the run's message was
 * delivered) and whether the run finished. A run that raised something and never delivered its message did not tell anyone.
 *
 * The bounds below are technical (a prompt cannot hold everything; a row set cannot grow without end). They are NOT a retention policy: no
 * record expires by time. How long records are kept is the owner's to set; until then they live as long as the check, the Brick or the person.
 */

/** How many records a check is handed (the most recently seen). */
export const MAX_HANDED_RECORDS = 50;
/** How many records a check keeps; past it the longest unseen go. */
export const MAX_RECORDS_PER_CHECK = 500;

// The original message-id form is still accepted, never an ordinary sender or mail link.
const REF = /^(?:[A-Za-z0-9_.:=+\/~$%-]+|<(?=[^@]*[0-9=+])[A-Za-z0-9_.=+\/~$%-]+@[A-Za-z0-9_.-]+>)$/;
// Also recheck old rows. A cut key with a made-up prefix can still identify its owner.
const KEY_FRAGMENT = /\b[a-z]{2,6}_(?=[a-zA-Z0-9]*\d)(?=[a-zA-Z0-9]*[A-Z])[a-zA-Z0-9]+/;
const storedRunId = z.string().uuid();
const safeId = (id: string) => !id.includes('://') && !/^(?:https?:|mailto:|www\.)/i.test(id) && !hasSecretShape(id) && !KEY_FRAGMENT.test(id) && redactCredentialMaterial(id) === id;

/** The sender already hides secrets. Recheck both on storage and on reading a result kept by an older sender. */
export function hiddenCheckResult(text: string): string {
  return hasSecretShape(text) || KEY_FRAGMENT.test(text) || redactCredentialMaterial(text) !== text ? '[hidden]' : text;
}

/** One thing a run raised: the source's id for it and a short word for what it saw ("failed", "paid"). Nothing else. */
const raisedOne = z
  .object({
    source: z.string().trim().regex(/^[a-z0-9][a-z0-9_.:-]{0,39}$/).refine(safeId),
    ref: z
      .string()
      .trim()
      .max(200)
      .regex(REF)
      .refine(safeId),
    state: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,23}$/).refine(safeId).optional(),
  })
  .strict();

/**
 * What a run says it raised. A thing that is not an id (a subject, a link, a field that is not allowed) is LEFT OUT, and so is any past the
 * bound: the rest of the report still stands. A run's report (and above all the delivery mark, which stops a message being sent twice) is never
 * refused because of what it listed.
 */
export const raisedSchema = z.preprocess(
  // Anything that is not a list (null, a string, an object) counts as nothing listed, not as a reason to refuse the report.
  (value) => (Array.isArray(value) ? value.filter((one) => raisedOne.safeParse(one).success).slice(0, MAX_HANDED_RECORDS) : []),
  z.array(raisedOne).max(MAX_HANDED_RECORDS)
);
export type Raised = z.infer<typeof raisedOne>[];

/** One record as a run is handed it. */
export interface HandedRecord {
  source: string;
  ref: string;
  /** What it was last seen as. */
  state: string;
  /** What the person was last told it was; null when they were never told. */
  toldState: string | null;
  toldAt: string | null;
  toldRunId: string | null;
  version: number;
  settlement: 'open' | 'got_it' | 'done' | 'remind';
  remindAt: string | null;
}

/** What a check is handed with its run (the ids of what it already raised, and when it last looked completely). */
export interface Checkpoint {
  /** When the last run of this check that saw everything it meant to STARTED looking (a mail that came while it read is after this time); null when none has. Look from here (looking further back is fine for the things listed; a thing older than the list is not). */
  lastCompleteAt: string | null;
  told: HandedRecord[];
  /** Only the local repetition check reads these. The prompt never sees them. */
  repeats?: string[];
}

/** Whether a raised thing is a repeat: the person was already told this very state. */
export function isRepeat(record: { state: string; toldState: string | null; toldAt: Date | string | null } | undefined, state: string): boolean {
  return !!record && record.toldAt !== null && record.toldState === state;
}

type Tx = Prisma.TransactionClient;
interface RunScope {
  id: string;
  itemId: string;
  ownerId: string;
  botId: string;
}

/** App references are the checking Brick's own grants. A stale report cannot reintroduce a disconnected grant.
 * Legacy local sources have short names instead of UUIDs. Keep the original positions for matching lines in chat. */
export async function grantedEntries(tx: Tx, botId: string, list: Raised) {
  const ids = [...new Set(list.map((one) => one.source).filter((source) => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(source)))];
  const missing = new Set(ids);
  if (ids.length) {
    const granted = await tx.botMcpServer.findMany({ where: { botId, id: { in: ids } }, select: { id: true } });
    for (const grant of granted) missing.delete(grant.id);
  }
  return list.map((one) => missing.has(one.source) ? null : one);
}

/** The same id twice in one list is one thing (the last state wins). */
const uniqueOf = (raised: Raised): Raised => [...new Map(raisedSchema.parse(raised).map((one) => [`${one.source}\u0000${one.ref}`, one])).values()];

// Undo is tied to the version and cannot restore a consumed reminder or an earlier version's decision.
const reopened = (at: Date) => ({ settlement: 'open', settledAt: at, remindAt: null, lastActionId: null, undoId: null });

/**
 * One thing: seen at `now`, and told at `toldAt` when given. Chronological, so a write that arrives late (a run handed out again, a lapse
 * sweep) never replaces newer facts: a told fact applies only if it is newer than the one kept, and an observation only if it is not older than
 * the last. A changed state is a new version; a state that is the same is not. A missing record is created. Nothing here reads or keeps words.
 */
async function keep(tx: Tx, run: RunScope, one: Raised[number], now: Date, toldAt: Date | null, toldIndex: number | null = null): Promise<void> {
  const state = one.state ?? 'seen';
  const kept = await tx.brickCheckRecord.findUnique({ where: { itemId_source_ref: { itemId: run.itemId, source: one.source, ref: one.ref } } });
  if (!kept) {
    const told = toldAt ? { toldState: state, toldAt, toldRunId: run.id, toldIndex } : {};
    await tx.brickCheckRecord.create({ data: { itemId: run.itemId, ownerId: run.ownerId, botId: run.botId, source: one.source, ref: one.ref, state, settledAt: now, firstSeenAt: now, lastSeenAt: now, ...told } });
    return;
  }
  if (kept.ownerId !== run.ownerId || kept.botId !== run.botId) return;
  const newerTold = toldAt !== null && (kept.toldAt === null || toldAt > kept.toldAt);
  const newerSeen = now >= kept.lastSeenAt;
  const data: Prisma.BrickCheckRecordUpdateInput = {};
  if (newerSeen) data.lastSeenAt = now;
  // A reminder is spent only when that item actually reaches chat. A re-delivered report cannot undo a later action.
  if (newerTold && kept.remindAt && kept.remindAt <= toldAt && kept.settlement === 'remind') {
    Object.assign(data, reopened(toldAt));
  }
  // A told fact is also the latest thing seen when it is the newest of either; an older one leaves the state alone
  if (newerTold && newerSeen) {
    if (kept.state !== state) Object.assign(data, { ...reopened(now), state, toldRunId: null, toldIndex: null, version: { increment: 1 } });
    Object.assign(data, { toldState: state, toldAt, toldRunId: run.id, toldIndex });
  } else if (newerTold) {
    // Told later than it was told before, but a newer observation is already kept: the told fact stands, the observed state is not rolled back
    Object.assign(data, { toldState: state, toldAt, toldRunId: run.id, toldIndex });
  } else if (!toldAt && newerSeen && kept.state !== state) {
    Object.assign(data, { ...reopened(now), state, toldRunId: null, toldIndex: null, version: { increment: 1 } });
  }
  if (Object.keys(data).length > 0) await tx.brickCheckRecord.update({ where: { id: kept.id }, data });
}

/** Past the bound, the ones unseen the longest go (ties by id, so which ones go is the same every time). */
async function prune(tx: Tx, itemId: string): Promise<void> {
  const count = await tx.brickCheckRecord.count({ where: { itemId } });
  if (count <= MAX_RECORDS_PER_CHECK) return;
  // An explicit request to be reminded must survive newer reads.
  const old = await tx.brickCheckRecord.findMany({
    where: { itemId, remindAt: null }, orderBy: [{ lastSeenAt: 'asc' }, { id: 'desc' }],
    take: count - MAX_RECORDS_PER_CHECK, select: { id: true },
  });
  await tx.brickCheckRecord.deleteMany({ where: { id: { in: old.map((row) => row.id) } } });
}

/**
 * What the run's message carried, at the moment it was delivered: these were TOLD. Kept right then, so a run that fails afterwards, or is handed
 * out again, still has them told. Only what the message carried is told, never what a later try finds.
 */
export async function recordTold(tx: Tx, run: RunScope, raised: Raised, deliveredAt: Date): Promise<void> {
  const carried = await grantedEntries(tx, run.botId, raisedSchema.parse(raised));
  for (const one of uniqueOf(carried.filter((entry) => entry !== null))) {
    const index = carried.findLastIndex((entry) => entry?.source === one.source && entry.ref === one.ref);
    await keep(tx, run, one, deliveredAt, deliveredAt, index);
  }
  await prune(tx, run.itemId);
}

/** What a finished run saw (told or not) and what it saw but left out because it was already told: seen again now, told as before. */
export async function recordSeen(tx: Tx, run: RunScope, seen: Raised, held: Raised, now: Date): Promise<void> {
  const observations = (await grantedEntries(tx, run.botId, uniqueOf(seen))).filter((one) => one !== null);
  if (observations.length) {
    // The parent lock is already held. Insert unseen references in one trip, then apply version rules to existing rows only.
    const added = await tx.brickCheckRecord.createManyAndReturn({
      data: observations.map(({ source, ref, state }) => ({
        itemId: run.itemId, ownerId: run.ownerId, botId: run.botId, source, ref, state: state ?? 'seen',
        firstSeenAt: now, lastSeenAt: now, settledAt: now,
      })),
      skipDuplicates: true, select: { source: true, ref: true },
    });
    const inserted = new Set(added.map((one) => JSON.stringify([one.source, one.ref])));
    for (const one of observations) if (!inserted.has(JSON.stringify([one.source, one.ref]))) await keep(tx, run, one, now, null);
  }
  for (const one of await grantedEntries(tx, run.botId, uniqueOf(held))) {
    if (!one) continue;
    const kept = await tx.brickCheckRecord.findFirst({ where: { itemId: run.itemId, ownerId: run.ownerId, botId: run.botId, source: one.source, ref: one.ref } });
    // Left out because it was already told: seen again now. Only when this look is not older than the one kept (the run took `now` before it waited for the
    // item's lock, and a newer writer may have been through since); told as before, whatever state it was last seen in
    if (!kept || kept.lastSeenAt > now) continue;
    const data: Prisma.BrickCheckRecordUpdateInput = { lastSeenAt: now };
    // A state it names is the latest thing seen (a record told as failed, seen as paid, and seen as failed again shows failed): a new version only when it changed
    if (one.state && one.state !== kept.state) Object.assign(data, { ...reopened(now), state: one.state, toldRunId: null, toldIndex: null, version: { increment: 1 } });
    await tx.brickCheckRecord.updateMany({ where: { id: kept.id, lastSeenAt: { lte: now } }, data });
  }
  await prune(tx, run.itemId);
}

/** A notification at a person-picked time is not a fresh read of the check. */
export interface CheckHistory {
  lastRun: { at: string; outcome: 'spoke' | 'quiet' | 'waiting' | 'failed' | 'partial'; complete: boolean } | null;
  lastMessage: { at: string; result: string | null } | null;
}

/** One previous run and one actual delivery per check, requested separately so a quiet or failed read cannot erase a message.
 * The stored result already has the run's VARCHAR(1000) bound. No transcript or new copy is kept. */
export async function historyOf(run: { itemId: string; runId: string }, db: Tx | typeof prisma = prisma): Promise<CheckHistory> {
  const { recordsClearedAt } = await db.brickItem.findUniqueOrThrow({ where: { id: run.itemId }, select: { recordsClearedAt: true } });
  const scope = { itemId: run.itemId, id: { not: run.runId }, ...(recordsClearedAt ? { claimedAt: { gt: recordsClearedAt } } : {}) };
  const [last, delivered] = await Promise.all([
    db.brickItemRun.findFirst({
      where: { ...scope, itemReminder: false, state: { in: ['done', 'failed'] }, finishedAt: { not: null } },
      orderBy: [{ finishedAt: 'desc' }, { id: 'desc' }],
      select: { finishedAt: true, state: true, outcome: true, complete: true },
    }),
    db.brickItemRun.findFirst({
      where: { ...scope, deliveredAt: { not: null }, deliveredEventId: { not: null } },
      orderBy: [{ deliveredAt: 'desc' }, { id: 'desc' }],
      select: { deliveredAt: true, result: true, deliveredReport: true },
    }),
  ]);
  const copy = delivered?.deliveredReport;
  // What was delivered comes first: the finish report's result can differ from the text that was sent.
  const text = (copy && typeof copy === 'object' && !Array.isArray(copy) && typeof copy.result === 'string' ? copy.result : null) ?? delivered?.result ?? null;
  return {
    lastRun: last?.finishedAt ? {
      at: last.finishedAt.toISOString(),
      outcome: last.state === 'failed' ? 'failed' : !last.complete ? 'partial' : last.outcome === 'spoke' || last.outcome === 'waiting' ? last.outcome : 'quiet',
      complete: last.complete,
    } : null,
    lastMessage: delivered?.deliveredAt ? { at: delivered.deliveredAt.toISOString(), result: text === null ? null : hiddenCheckResult(text).slice(0, 1000) } : null,
  };
}

/** Newest records per check. A requested reminder must reach the host even if newer observations filled the page. */
export async function checkpointsOf(itemIds: string[], db: Tx | typeof prisma = prisma, now: Date = new Date()): Promise<Map<string, Checkpoint>> {
  const out = new Map<string, Checkpoint>();
  for (const itemId of new Set(itemIds)) {
    const item = await db.brickItem.findUniqueOrThrow({ where: { id: itemId }, select: { ownerId: true, botId: true, recordsClearedAt: true } });
    const scope = { itemId, ownerId: item.ownerId, botId: item.botId };
    const [due, records, last] = await Promise.all([
      db.brickCheckRecord.findMany({ where: { ...scope, settlement: 'remind', remindAt: { lte: now } }, orderBy: [{ remindAt: 'asc' }, { id: 'asc' }], take: MAX_HANDED_RECORDS }),
      db.brickCheckRecord.findMany({ where: scope, orderBy: [{ lastSeenAt: 'desc' }, { id: 'asc' }], take: MAX_RECORDS_PER_CHECK }),
      db.brickItemRun.findFirst({
        where: { itemId, state: 'done', complete: true, itemReminder: false, finishedAt: { not: null }, ...(item.recordsClearedAt ? { claimedAt: { gt: item.recordsClearedAt } } : {}) },
        orderBy: { claimedAt: 'desc' }, select: { claimedAt: true },
      }),
    ]);
    const rows = [...new Map([...due, ...records].map((row) => [row.id, row])).values()];
    const told: HandedRecord[] = [];
    const repeats: string[] = [];
    for (const row of rows) {
      const { source, ref, state, toldState, version, toldRunId, settlement } = row;
      if (!raisedOne.safeParse({ source, ref, state }).success || (toldState && !raisedOne.safeParse({ source, ref, state: toldState }).success)) continue;
      if (settlement !== 'open' && settlement !== 'got_it' && settlement !== 'done' && settlement !== 'remind') continue;
      if (toldRunId && !storedRunId.safeParse(toldRunId).success) continue;
      if (told.length === MAX_HANDED_RECORDS) {
        // Only the bounded list's remaining delivered versions. Preserve repetition checks outside the prompt
        // without handing the model more content. SHA-256 uses the same tuple encoding as BrickCheckRecords.
        if (toldRunId && row.toldAt && toldState === state) {
          repeats.push(createHash('sha256').update(JSON.stringify([source, ref, toldState])).digest('hex'));
        }
        continue;
      }
      told.push({ source, ref, state, toldState: toldRunId ? toldState : null, toldAt: row.toldAt?.toISOString() ?? null, version, settlement, remindAt: row.remindAt?.toISOString() ?? null, toldRunId });
    }
    out.set(itemId, { lastCompleteAt: last?.claimedAt.toISOString() ?? null, told, ...(repeats.length ? { repeats } : {}) });
  }
  return out;
}

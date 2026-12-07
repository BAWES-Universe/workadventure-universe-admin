import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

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

/** A source's own id for a thing: letters, digits and the marks ids are made of (`<abc@mail.example>`), never spaces, a link or a sentence. */
const REF = /^[A-Za-z0-9_.:@=+/~<>$%-]{1,200}$/;

/** One thing a run raised: the source's id for it and a short word for what it saw ("failed", "paid"). Nothing else. */
const raisedOne = z
  .object({
    source: z.string().trim().regex(/^[a-z0-9][a-z0-9_.:-]{0,39}$/),
    ref: z
      .string()
      .trim()
      .regex(REF)
      .refine((ref) => !ref.includes('://'), { message: 'an id is not a link' }),
    state: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,23}$/).optional(),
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
}

/** What a check is handed with its run (the ids of what it already raised, and when it last looked completely). */
export interface Checkpoint {
  /** When the last run of this check that saw everything it meant to STARTED looking (a mail that came while it read is after this time); null when none has. Look from here (looking further back is fine for the things listed; a thing older than the list is not). */
  lastCompleteAt: string | null;
  told: HandedRecord[];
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

/** The same id twice in one list is one thing (the last state wins). */
const uniqueOf = (raised: Raised): Raised => [...new Map(raised.map((one) => [`${one.source}\u0000${one.ref}`, one])).values()];

/**
 * One thing: seen at `now`, and told at `toldAt` when given. Chronological, so a write that arrives late (a run handed out again, a lapse
 * sweep) never replaces newer facts: a told fact applies only if it is newer than the one kept, and an observation only if it is not older than
 * the last. A changed state is a new version; a state that is the same is not. A missing record is created. Nothing here reads or keeps words.
 */
async function keep(tx: Tx, run: RunScope, one: Raised[number], now: Date, toldAt: Date | null): Promise<void> {
  const state = one.state ?? 'seen';
  const kept = await tx.brickCheckRecord.findUnique({ where: { itemId_source_ref: { itemId: run.itemId, source: one.source, ref: one.ref } } });
  if (!kept) {
    const told = toldAt ? { toldState: state, toldAt, toldRunId: run.id } : {};
    await tx.brickCheckRecord.create({ data: { itemId: run.itemId, ownerId: run.ownerId, botId: run.botId, source: one.source, ref: one.ref, state, firstSeenAt: now, lastSeenAt: now, ...told } });
    return;
  }
  const newerTold = toldAt !== null && (kept.toldAt === null || toldAt > kept.toldAt);
  const newerSeen = now >= kept.lastSeenAt;
  const data: Prisma.BrickCheckRecordUpdateInput = {};
  if (newerSeen) data.lastSeenAt = now;
  // A told fact is also the latest thing seen when it is the newest of either; an older one leaves the state alone
  if (newerTold && newerSeen) {
    if (kept.state !== state) Object.assign(data, { state, version: { increment: 1 } });
    Object.assign(data, { toldState: state, toldAt, toldRunId: run.id });
  } else if (newerTold) {
    // Told later than it was told before, but a newer observation is already kept: the told fact stands, the observed state is not rolled back
    Object.assign(data, { toldState: state, toldAt, toldRunId: run.id });
  } else if (!toldAt && newerSeen && kept.state !== state) {
    Object.assign(data, { state, version: { increment: 1 } });
  }
  if (Object.keys(data).length > 0) await tx.brickCheckRecord.update({ where: { id: kept.id }, data });
}

/** Past the bound, the ones unseen the longest go (ties by id, so which ones go is the same every time). */
async function prune(tx: Tx, itemId: string): Promise<void> {
  const count = await tx.brickCheckRecord.count({ where: { itemId } });
  if (count <= MAX_RECORDS_PER_CHECK) return;
  const old = await tx.brickCheckRecord.findMany({ where: { itemId }, orderBy: [{ lastSeenAt: 'desc' }, { id: 'asc' }], skip: MAX_RECORDS_PER_CHECK, select: { id: true } });
  await tx.brickCheckRecord.deleteMany({ where: { id: { in: old.map((row) => row.id) } } });
}

/**
 * What the run's message carried, at the moment it was delivered: these were TOLD. Kept right then, so a run that fails afterwards, or is handed
 * out again, still has them told. Only what the message carried is told, never what a later try finds.
 */
export async function recordTold(tx: Tx, run: RunScope, raised: Raised, deliveredAt: Date): Promise<void> {
  for (const one of uniqueOf(raised)) await keep(tx, run, one, deliveredAt, deliveredAt);
  await prune(tx, run.itemId);
}

/** What a finished run saw (told or not) and what it saw but left out because it was already told: seen again now, told as before. */
export async function recordSeen(tx: Tx, run: RunScope, seen: Raised, held: Raised, now: Date): Promise<void> {
  for (const one of uniqueOf(seen)) await keep(tx, run, one, now, null);
  for (const one of uniqueOf(held)) {
    const kept = await tx.brickCheckRecord.findFirst({ where: { itemId: run.itemId, source: one.source, ref: one.ref } });
    // Left out because it was already told: seen again now. Only when this look is not older than the one kept (the run took `now` before it waited for the
    // item's lock, and a newer writer may have been through since); told as before, whatever state it was last seen in
    if (!kept || kept.lastSeenAt > now) continue;
    const data: Prisma.BrickCheckRecordUpdateInput = { lastSeenAt: now };
    // A state it names is the latest thing seen (a record told as failed, seen as paid, and seen as failed again shows failed): a new version only when it changed
    if (one.state && one.state !== kept.state) Object.assign(data, { state: one.state, version: { increment: 1 } });
    await tx.brickCheckRecord.updateMany({ where: { id: kept.id, lastSeenAt: { lte: now } }, data });
  }
  await prune(tx, run.itemId);
}

/** What each of these checks is handed with its run: its records and its last complete look. One query each, never across checks. */
export async function checkpointsOf(itemIds: string[], db: Tx | typeof prisma = prisma): Promise<Map<string, Checkpoint>> {
  const out = new Map<string, Checkpoint>();
  for (const itemId of new Set(itemIds)) {
    const [records, last] = await Promise.all([
      db.brickCheckRecord.findMany({ where: { itemId }, orderBy: [{ lastSeenAt: 'desc' }, { id: 'asc' }], take: MAX_HANDED_RECORDS }),
      db.brickItemRun.findFirst({ where: { itemId, state: 'done', complete: true, finishedAt: { not: null } }, orderBy: { claimedAt: 'desc' }, select: { claimedAt: true } }),
    ]);
    out.set(itemId, {
      lastCompleteAt: last?.claimedAt.toISOString() ?? null,
      told: records.map((row) => ({ source: row.source, ref: row.ref, state: row.state, toldState: row.toldState, toldAt: row.toldAt?.toISOString() ?? null })),
    });
  }
  return out;
}

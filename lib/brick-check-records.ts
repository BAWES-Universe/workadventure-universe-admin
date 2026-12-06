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

/** What a run says it raised: the source's id for each thing and a short word for what it saw ("failed", "paid"). Nothing else. */
export const raisedSchema = z
  .array(
    z
      .object({
        source: z.string().trim().regex(/^[a-z0-9][a-z0-9_.:-]{0,39}$/),
        ref: z.string().trim().min(1).max(200),
        state: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,23}$/).optional(),
      })
      .strict()
  )
  .max(MAX_HANDED_RECORDS);
export type Raised = z.infer<typeof raisedSchema>;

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
  /** When a run of this check last finished having seen everything it meant to; null when none has. Look from here (looking further back is safe: what was told is listed). */
  lastCompleteAt: string | null;
  told: HandedRecord[];
}

/** Whether a raised thing is a repeat: the person was already told this very state. */
export function isRepeat(record: { state: string; toldState: string | null; toldAt: Date | string | null } | undefined, state: string): boolean {
  return !!record && record.toldAt !== null && record.toldState === state;
}

type Tx = Prisma.TransactionClient;

/**
 * Keeps what a finished run raised. Seen is always kept; told only when the run's message was delivered (`deliveredAt`). Run again with the
 * same report it changes nothing more (a state that is the same is not a new version). Scoped to the check, so nothing carries across checks.
 */
export async function recordRaised(
  tx: Tx,
  run: { id: string; itemId: string; ownerId: string; botId: string },
  raised: Raised,
  deliveredAt: Date | null,
  now: Date
): Promise<void> {
  // The same id twice in one report is one thing
  const unique = [...new Map(raised.map((one) => [`${one.source}\u0000${one.ref}`, one])).values()];
  for (const one of unique) {
    const state = one.state ?? 'seen';
    const kept = await tx.brickCheckRecord.findUnique({ where: { itemId_source_ref: { itemId: run.itemId, source: one.source, ref: one.ref } } });
    const told = deliveredAt ? { toldState: state, toldAt: deliveredAt, toldRunId: run.id } : {};
    if (!kept) {
      await tx.brickCheckRecord.create({ data: { itemId: run.itemId, ownerId: run.ownerId, botId: run.botId, source: one.source, ref: one.ref, state, firstSeenAt: now, lastSeenAt: now, ...told } });
    } else {
      await tx.brickCheckRecord.update({ where: { id: kept.id }, data: { lastSeenAt: now, ...(kept.state === state ? {} : { state, version: { increment: 1 } }), ...told } });
    }
  }
  // Past the bound, the ones unseen the longest go
  const count = await tx.brickCheckRecord.count({ where: { itemId: run.itemId } });
  if (count > MAX_RECORDS_PER_CHECK) {
    const old = await tx.brickCheckRecord.findMany({ where: { itemId: run.itemId }, orderBy: { lastSeenAt: 'desc' }, skip: MAX_RECORDS_PER_CHECK, select: { id: true } });
    await tx.brickCheckRecord.deleteMany({ where: { id: { in: old.map((row) => row.id) } } });
  }
}

/** What each of these checks is handed with its run: its records and its last complete look. One query each, never across checks. */
export async function checkpointsOf(itemIds: string[], db: Tx | typeof prisma = prisma): Promise<Map<string, Checkpoint>> {
  const out = new Map<string, Checkpoint>();
  for (const itemId of new Set(itemIds)) {
    const [records, last] = await Promise.all([
      db.brickCheckRecord.findMany({ where: { itemId }, orderBy: { lastSeenAt: 'desc' }, take: MAX_HANDED_RECORDS }),
      db.brickItemRun.findFirst({ where: { itemId, state: 'done', complete: true, finishedAt: { not: null } }, orderBy: { finishedAt: 'desc' }, select: { finishedAt: true } }),
    ]);
    out.set(itemId, {
      lastCompleteAt: last?.finishedAt?.toISOString() ?? null,
      told: records.map((row) => ({ source: row.source, ref: row.ref, state: row.state, toldState: row.toldState, toldAt: row.toldAt?.toISOString() ?? null })),
    });
  }
  return out;
}

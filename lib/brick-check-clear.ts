import { Prisma } from '@prisma/client';
import { raisedSchema, recordTold } from '@/lib/brick-check-records';

type Tx = Prisma.TransactionClient;

/** Held by the check until commit. Any still unsent item reminder must use the owner's latest choice. */
export async function dropOldItemReminders(tx: Tx, itemId: string, now: Date, previousDue: Date | null) {
  if (!previousDue) return;
  await tx.brickItemRun.updateMany({
    where: { itemId, itemReminder: true, state: 'claimed', deliveredEventId: null, claimedAt: { gte: previousDue } },
    data: { state: 'dropped', finishedAt: now },
  });
}

/**
 * Caller holds each check FOR UPDATE, the same lock as a report. Clear even the delivery's recovery copy,
 * preserving the fact of delivery so it can never be sent twice. The cutoff stops an in-flight report
 * restoring a forgotten reference. Deleting a record also removes every action on it.
 */
async function clearLocked(tx: Tx, ids: string[], source?: string) {
  if (ids.length === 0) return;
  // A disconnected App must not interrupt a delivery, silence history or clear a reminder of another App.
  if (source) {
    const affected = await tx.$queryRaw<{ id: string }[]>`
      SELECT item_id AS id FROM brick_check_records WHERE item_id IN (${Prisma.join(ids)}) AND source = ${source}
      UNION
      SELECT item_id AS id FROM brick_item_runs WHERE item_id IN (${Prisma.join(ids)})
        AND (delivered_report->'raised' @> jsonb_build_array(jsonb_build_object('source', ${source}::text))
          OR delivered_report->'held' @> jsonb_build_array(jsonb_build_object('source', ${source}::text)))`;
    ids = affected.map((row) => row.id);
    if (ids.length === 0) return;
    // The cutoff below stops any report that began earlier from writing again, the late recovery of a delivered message included. A message
    // that went out with several Apps' items whose own record was never written (that write is separate from the delivery mark) would lose the other
    // Apps' items for good, so they are told here, in this transaction. This App's own are removed with the rest right after.
    const flying = await tx.brickItemRun.findMany({
      where: { itemId: { in: ids }, state: 'claimed', deliveredEventId: { not: null }, deliveredAt: { not: null } },
      select: { id: true, itemId: true, deliveredAt: true, deliveredReport: true, item: { select: { ownerId: true, botId: true } } },
    });
    for (const run of flying) {
      const copy = run.deliveredReport;
      const raised = raisedSchema.parse(copy && typeof copy === 'object' && !Array.isArray(copy) ? copy.raised : null);
      if (raised.length > 0) await recordTold(tx, { id: run.id, itemId: run.itemId, ownerId: run.item.ownerId, botId: run.item.botId }, raised, run.deliveredAt!);
    }
  }
  const now = new Date();
  const itemId = { in: ids };
  await tx.brickItem.updateMany({ where: { id: itemId }, data: { recordsClearedAt: now } });
  // An unsent reminder might batch entries from different Apps. Invalidate the occurrence, keeping every
  // other App's pending reminder due for the next poll. No check outside the affected set is touched.
  await tx.brickItemRun.updateMany({
    where: { itemId, itemReminder: true, state: 'claimed', deliveredEventId: null },
    data: { state: 'dropped', finishedAt: now },
  });
  await tx.brickCheckRecord.deleteMany({ where: { itemId, ...(source ? { source } : {}) } });
  if (!source) {
    await tx.$executeRaw`
      UPDATE brick_item_runs SET delivered_report = delivered_report - 'raised' - 'held'
      WHERE item_id IN (${Prisma.join(ids)}) AND (delivered_report ? 'raised' OR delivered_report ? 'held')`;
  } else {
    // The check's chat positions must not shift when one App disappears. The record itself
    // keeps its original index. Null slots also keep the original number of items unambiguous.
    await tx.$executeRaw`
      UPDATE brick_item_runs SET delivered_report = jsonb_set(delivered_report, '{raised}', (
        SELECT jsonb_agg(CASE WHEN entry->>'source' = ${source} THEN 'null'::jsonb ELSE entry END ORDER BY idx)
        FROM jsonb_array_elements(delivered_report->'raised') WITH ORDINALITY AS entries(entry, idx)
      ))
      WHERE item_id IN (${Prisma.join(ids)})
        AND delivered_report->'raised' @> jsonb_build_array(jsonb_build_object('source', ${source}::text))`;
    // What was left out has no chat positions: that App's entries are simply gone
    await tx.$executeRaw`
      UPDATE brick_item_runs SET delivered_report = jsonb_set(delivered_report, '{held}', (
        SELECT COALESCE(jsonb_agg(entry ORDER BY idx) FILTER (WHERE entry->>'source' IS DISTINCT FROM ${source}), '[]'::jsonb)
        FROM jsonb_array_elements(delivered_report->'held') WITH ORDINALITY AS entries(entry, idx)
      ))
      WHERE item_id IN (${Prisma.join(ids)})
        AND delivered_report->'held' @> jsonb_build_array(jsonb_build_object('source', ${source}::text))`;
  }
}

/** Forget one check while holding its item lock. */
export async function clearCheckReferences(tx: Tx, itemId: string, source?: string) {
  await clearLocked(tx, [itemId], source);
}

/** The owner's “forget everything” includes the references their own Brick remembers for checks. */
export async function clearOwnerCheckReferences(tx: Tx, botId: string, ownerId: string) {
  const checks = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM brick_items WHERE bot_id = ${botId} AND owner_id = ${ownerId}
    AND kind <> 'reminder' ORDER BY (parent_id IS NOT NULL), id FOR UPDATE`;
  await clearLocked(tx, checks.map((row) => row.id));
}

/** An App is the grant the checking Brick actually used, never its display name or a model's guess. */
export async function clearAppCheckReferences(tx: Tx, grants: { id: string; botId: string }[]) {
  for (const grant of [...grants].sort((a, b) => a.botId.localeCompare(b.botId))) {
    const checks = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM brick_items WHERE bot_id = ${grant.botId} AND kind <> 'reminder' ORDER BY (parent_id IS NOT NULL), id FOR UPDATE`;
    await clearLocked(tx, checks.map((row) => row.id), grant.id);
  }
}

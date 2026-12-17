import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { discoverListingSql, holdListing, releaseHold, reviewableListing, reviewHoldSource } from '@/lib/discover';
import { alertCases } from '@/lib/discover-case-alerts';
import type { ReportReason } from '@/lib/discover-case-words';
import { notFound } from '@/lib/discover-http';

/** The exact public read predicate and the insert share one snapshot. No count changes the listing. */
export async function reportListing(listingId: string, reporterId: string, reason: ReportReason, text?: string) {
  const now = new Date();
  const [row] = await prisma.$queryRaw<Array<{ number: number }>>`
    INSERT INTO "discover_cases" ("item_id", "listing_id", "reporter_id", "reason", "text", "next_alert_at")
    SELECT i."id", l."id", ${reporterId}, ${reason}, ${text || null}, ${now}
    ${discoverListingSql(now)} AND l."id" = ${listingId}
      AND EXISTS (SELECT 1 FROM "users" u WHERE u."id" = ${reporterId} AND NOT u."is_guest")
    RETURNING "number"`;
  if (!row) throw notFound();
  // The case is durable. An alert outage cannot turn a successful report into a second submission.
  await alertCases(now, row.number).catch(() => undefined);
  return { reported: true };
}

/** No case number, reporter, reason or copy of the report crosses the maker boundary, in either direction. */
export async function askForReview(itemId: string, ownerId: string) {
  const opened = await prisma.$transaction(async (tx) => {
    const listingId = await reviewableListing(tx, itemId, ownerId);
    if (!listingId) throw notFound();
    const last = await tx.discoverCase.findFirst({
      where: { itemId, heldAt: { not: null } },
      orderBy: [{ heldAt: 'desc' }, { number: 'desc' }],
      select: { number: true, reviewAt: true, closedAt: true },
    });
    if (last?.reviewAt && !last.closedAt) return null; // double tap or a retried request
    const now = new Date();
    const reopen = { reviewAt: now, nextAlertAt: now, closedAt: null, acknowledgedAt: null, handledBy: null };
    if (last) {
      await tx.discoverCase.update({ where: { number: last.number }, data: reopen });
      return last.number;
    }
    // An existing admin hold, including one that reached a copy, need not have started with a report.
    const row = await tx.discoverCase.create({ data: { itemId, listingId, heldAt: now, reason: 'review', ...reopen } });
    return row.number;
  });
  if (opened !== null) await alertCases(new Date(), opened).catch(() => undefined);
  return { requested: true };
}

type AdminCase = {
  number: number;
  itemId: string;
  title: string | null;
  reporterId: string | null;
  reason: ReportReason | 'review';
  text: string | null;
  createdAt: Date;
  held: boolean;
  reviewAt: Date | null;
};

// Same page size as listOnDiscover. Cases survive a deleted item, which can still be closed.
const PAGE = 24;
export async function openCases(adminId: string, before?: number) {
  const rows = await prisma.$queryRaw<AdminCase[]>`
    SELECT c."number", c."item_id" AS "itemId", l."shown_title" AS "title",
      -- A super admin may also be the maker. Hide both identity and free text when this is their
      -- own item, or when a deleted item no longer tells us whose it was.
      CASE WHEN COALESCE(a."owner_id", t."maker_id") <> ${adminId} THEN c."reporter_id" END AS "reporterId",
      CASE WHEN COALESCE(a."owner_id", t."maker_id") <> ${adminId} THEN c."text" END AS "text",
      c."reason", c."created_at" AS "createdAt",
      c."review_at" AS "reviewAt", (c."held_at" IS NOT NULL AND i."universe_hold" IS NOT NULL) AS "held"
    FROM "discover_cases" c
    LEFT JOIN "discover_listings" l ON l."id" = c."listing_id"
    LEFT JOIN "discover_items" i ON i."id" = c."item_id"
    LEFT JOIN "artifacts" a ON a."id" = i."artifact_id"
    LEFT JOIN "brick_templates" t ON t."id" = i."brick_template_id"
    WHERE c."closed_at" IS NULL AND (${before ?? null}::int IS NULL OR c."number" < ${before ?? null}::int)
    ORDER BY c."number" DESC LIMIT ${PAGE + 1}`;
  const cases = await Promise.all(rows.slice(0, PAGE).map(async (row) => {
    const source = row.reviewAt && !row.held ? await reviewHoldSource(row.itemId) : null;
    return { ...row, held: row.held || source === 'orphan', source: source === 'orphan' ? null : source };
  }));
  return { cases, next: rows.length > PAGE ? rows[PAGE - 1].number : null };
}

export type CaseAction = 'hold' | 'release' | 'close';

export async function handleCase(number: number, action: CaseAction, reviewAt: Date | null, adminId: string) {
  const where = { number, closedAt: null, reviewAt };
  const found = await prisma.discoverCase.findFirst({ where, select: { listingId: true, heldAt: true } });
  if (!found) throw notFound();
  const now = new Date();
  const record = async (tx: Prisma.TransactionClient) => {
    // A stale tab cannot close a newer appeal or silently undo another admin's action.
    const { count } = await tx.discoverCase.updateMany({
      where: { ...where, heldAt: found.heldAt },
      data: {
        acknowledgedAt: now, handledBy: adminId, nextAlertAt: null,
        ...(action === 'hold' ? { heldAt: now } : { closedAt: now }),
      },
    });
    if (!count) throw notFound();
  };
  if (action === 'hold') {
    // The reporter's reason and note are private. Send only the existing fixed policy code to the listing.
    await holdListing(found.listingId, 'policy', adminId, now, record);
  } else if (action === 'release') {
    if (!found.heldAt || !(await releaseHold(found.listingId, adminId, undefined, record))) throw notFound();
  } else {
    await record(prisma); // Closing a case never releases the item by itself.
  }
  return { handled: true };
}

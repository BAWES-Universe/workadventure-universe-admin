import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { committedBeforeFailure, discoverListingSql, expectHoldCount, holdListing, releaseHold, reviewableListing, reviewHoldSource, type ExpectHold } from '@/lib/discover';
import { alertCases, ESCALATION_MS } from '@/lib/discover-case-alerts';
import type { ReportReason } from '@/lib/discover-case-words';
import { notFound } from '@/lib/discover-http';
import { DiscoverError } from '@/lib/discover-shelves';

/**
 * Abuse limits (reporting is open to any member). Industry practice for user-generated content is to cap and
 * de-duplicate reports so one account cannot flood the moderation queue or its alert channel: a person's repeat
 * report of the same item adds nothing, and a daily ceiling per person holds even across many items.
 */
export const REPORT_LIMITS = {
  /** Reports one person may open in 24 hours, across all items. */
  perReporterPerDay: 20,
  /** Open cases one listing may hold. Past this, an admin already has plenty to act on. */
  openPerListing: 10,
};
const DAY_MS = 24 * 60 * 60_000;

/**
 * The exact public read predicate and the checks share one snapshot. No count changes the listing.
 * A second report by the same person on the same listing, or any report on a listing that already has
 * its share of open cases, answers like a normal report but stores and alerts nothing, so the answer tells
 * a flooder nothing. Only the per-person daily ceiling is visible, and only to the person who hit it.
 * A case opened while another is open on the same listing waits out the escalation interval before its
 * first alert, so one listing never pages twice at once.
 */
export async function reportListing(listingId: string, reporterId: string, reason: ReportReason, text?: string) {
  const now = new Date();
  const number = await prisma.$transaction(async (tx) => {
    // Serialize one person's reports and one listing's reports (always in this order), so the checks below cannot be raced.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'discover-report-by:' + reporterId}))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'discover-report-on:' + listingId}))`;
    const visible = await tx.$queryRaw<Array<{ one: number }>>`
      SELECT 1 AS one ${discoverListingSql(now)} AND l."id" = ${listingId}
        AND EXISTS (SELECT 1 FROM "users" u WHERE u."id" = ${reporterId} AND NOT u."is_guest")`;
    if (!visible.length) throw notFound();
    const same = await tx.discoverCase.count({ where: { listingId, reporterId, closedAt: null } });
    if (same) return null;
    const today = await tx.discoverCase.count({ where: { reporterId, createdAt: { gt: new Date(now.getTime() - DAY_MS) } } });
    if (today >= REPORT_LIMITS.perReporterPerDay) {
      throw new DiscoverError('too_many_reports', 429, 'Too many reports today. Try again tomorrow.');
    }
    const open = await tx.discoverCase.count({ where: { listingId, closedAt: null } });
    if (open >= REPORT_LIMITS.openPerListing) return null;
    const later = new Date(now.getTime() + ESCALATION_MS);
    const [row] = await tx.$queryRaw<Array<{ number: number }>>`
      INSERT INTO "discover_cases" ("item_id", "listing_id", "reporter_id", "reason", "text", "next_alert_at")
      SELECT i."id", l."id", ${reporterId}, ${reason}, ${text || null}, ${open ? later : now}
      ${discoverListingSql(now)} AND l."id" = ${listingId}
      ON CONFLICT ("reporter_id", "listing_id") WHERE "closed_at" IS NULL AND "reporter_id" IS NOT NULL DO NOTHING
      RETURNING "number"`;
    if (!row) throw notFound();
    return row.number;
  });
  // The case is durable. An alert outage cannot turn a successful report into a second submission.
  if (number !== null) await alertCases(now, number).catch(() => undefined);
  return { reported: true };
}

/**
 * The hold an item has now, read under its lock: the latest hold or release event of the item, and whether it set a hold. A case that was
 * made for a hold carries the time of that event (heldAt), so "the hold this case is about is the hold there is" is one comparison.
 * An item whose hold has no event of its own (it came from a copy's original, or from an original that is gone) has none: null.
 */
async function currentHold(tx: Prisma.TransactionClient, itemId: string): Promise<{ at: Date; set: boolean } | null> {
  const event = await tx.discoverEvent.findFirst({ where: { itemId, kind: 'hold' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { createdAt: true, data: true } });
  return event ? { at: event.createdAt, set: (event.data as { released?: boolean } | null)?.released !== true } : null;
}

/** No case number, reporter, reason or copy of the report crosses the maker boundary, in either direction. */
export async function askForReview(itemId: string, ownerId: string) {
  const opened = await prisma.$transaction(async (tx) => {
    const listingId = await reviewableListing(tx, itemId, ownerId);
    if (!listingId) throw notFound();
    // A report of the same person on the same listing is written under this lock (see reportListing): the check below for a case that is in
    // the way sees every report that has committed, and none can commit between that check and the write.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'discover-report-on:' + listingId}))`;
    const hold = await currentHold(tx, itemId);
    const now = new Date();
    const heldAt = hold?.set ? hold.at : now;
    const last = await tx.discoverCase.findFirst({
      where: { itemId, heldAt: { not: null } },
      orderBy: [{ heldAt: 'desc' }, { number: 'desc' }],
      select: { number: true, reviewAt: true, closedAt: true, heldAt: true, reporterId: true, listingId: true },
    });
    // A request that is open stands for the hold it was made for: a double tap or a retried request is that. A hold set again since (a release
    // and a new hold from the listing tool, which does not touch the appeal) is a new hold and a new request.
    const sameHold = !hold?.set || last?.heldAt?.getTime() === hold.at.getTime();
    if (last?.reviewAt && !last.closedAt && sameHold) return null;
    const reopen = { reviewAt: now, nextAlertAt: now, closedAt: null, acknowledgedAt: null, handledBy: null, heldAt };
    // An old case of a reporter cannot come back while that reporter has a newer open one on the same listing: the database allows one open
    // report per person and listing. The request then opens a case of its own (no reporter, no copy of anything they said), like any other hold.
    if (last && last.listingId !== listingId) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'discover-report-on:' + last.listingId}))`;
    const taken = last?.reporterId && last.closedAt
      ? await tx.discoverCase.findFirst({ where: { reporterId: last.reporterId, listingId: last.listingId, closedAt: null, number: { not: last.number } }, select: { number: true } })
      : null;
    if (last && !taken) {
      await tx.discoverCase.update({ where: { number: last.number }, data: reopen });
      return last.number;
    }
    // An existing admin hold, including one that reached a copy, need not have started with a report.
    const row = await tx.discoverCase.create({ data: { itemId, listingId, reason: 'review', ...reopen } });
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
  /** The reporter's choice: like their identity and note, it is not shown to the item's own maker (null then). */
  reason: ReportReason | 'review' | null;
  text: string | null;
  createdAt: Date;
  held: boolean;
  reviewAt: Date | null;
  /** What the admin looked at: a later action on the case, or a later hold or release of the item, is refused (see handleCase). */
  heldAt: Date | null;
  holdGen: number;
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
      CASE WHEN COALESCE(a."owner_id", t."maker_id") <> ${adminId} THEN c."reason" END AS "reason", c."created_at" AS "createdAt",
      c."review_at" AS "reviewAt", c."held_at" AS "heldAt",
      (SELECT count(*)::int FROM "discover_events" e WHERE e."item_id" = c."item_id" AND e."kind" = 'hold') AS "holdGen",
      (c."held_at" IS NOT NULL AND i."universe_hold" IS NOT NULL AND (h."at" IS NULL OR (h."set" AND h."at" = c."held_at"))) AS "held"
    FROM "discover_cases" c
    -- The hold this item has now: its latest hold or release event. A case is "held" only while that is the hold it was made for.
    LEFT JOIN LATERAL (
      SELECT e."created_at" AS "at", (e."data"->>'released') IS DISTINCT FROM 'true' AS "set" FROM "discover_events" e
      WHERE e."item_id" = c."item_id" AND e."kind" = 'hold' ORDER BY e."created_at" DESC, e."id" DESC LIMIT 1
    ) h ON true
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

/** What the admin's tab showed: the case's own marks and how many holds and releases the item had seen. */
export type SeenCase = { reviewAt: Date | null; heldAt: Date | null; holdGen: number };

export async function handleCase(number: number, action: CaseAction, seen: SeenCase, adminId: string) {
  // The tab names the case as it read it. A case another admin held, closed or appealed since is not the same case, and neither is an item
  // whose hold was set, lifted or replaced since (holdGen, checked under the item's lock): nothing here is read from the database to fill in
  // what the tab did not see.
  const where = { number, closedAt: null, reviewAt: seen.reviewAt, heldAt: seen.heldAt };
  const found = await prisma.discoverCase.findFirst({ where, select: { listingId: true, itemId: true } });
  if (!found) throw notFound();
  const now = new Date();
  // A hold made here is the hold the case is about: the case carries the time of that hold's own event.
  const record = async (tx: Prisma.TransactionClient, hold?: { createdAt: Date }) => {
    const { count } = await tx.discoverCase.updateMany({
      where,
      data: {
        acknowledgedAt: now, handledBy: adminId, nextAlertAt: null,
        ...(action === 'hold' ? { heldAt: hold?.createdAt ?? now } : { closedAt: now }),
      },
    });
    if (!count) throw notFound();
  };
  try {
    if (action === 'hold') {
      // The reporter's reason and note are private. Send only the existing fixed policy code to the listing.
      await holdListing(found.listingId, 'policy', adminId, now, record, expectHoldCount(seen.holdGen));
    } else if (action === 'release') {
      // Under the item's lock, before anything is written: the hold this tab looked at is the hold that is there now, and it is the hold this
      // case is about. A case made for an earlier hold cannot lift a hold that replaced it, even from a tab that has just looked again.
      const aboutThisHold: ExpectHold = async (tx, itemId) => {
        await expectHoldCount(seen.holdGen)(tx, itemId);
        const hold = await currentHold(tx, itemId);
        if (hold && !(hold.set && seen.heldAt && hold.at.getTime() === seen.heldAt.getTime())) {
          throw new DiscoverError('changed', 409, 'This case is about a hold that is not the hold there is now. Look again.');
        }
      };
      if (!seen.heldAt || !(await releaseHold(found.listingId, adminId, undefined, record, aboutThisHold))) throw notFound();
    } else {
      await record(prisma); // Closing a case never releases the item by itself.
    }
  } catch (error) {
    // The hold or the release and the case's mark are one step, and it committed. Only the follow-up (the copies and templates the hold reached)
    // failed: the answer says so and the case is not asked again (it would be refused). Nothing waits on this call: those items are brought in
    // line by the sweep (a released hold keeps its row, so what it reached is asked again), and lists never depend on it either.
    if (!committedBeforeFailure(error)) throw error;
    console.error('[Discover] Case #' + number + ' was handled; bringing the items it reaches in line failed and the sweep finishes it:', error instanceof Error ? error.message : 'unknown');
    return { handled: true, reconciling: true };
  }
  return { handled: true };
}

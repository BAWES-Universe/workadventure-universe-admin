import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { createHash } from 'node:crypto';
import { approveRefused, committedBeforeFailure, discoverListingSql, isRefusalRevision, refusalForms, expectHoldCount, holdListing, holdRevision, keepRefused, keptOff, orphanSources, releaseHold, reviewableListing, reviewHoldSource, type ExpectHold } from '@/lib/discover';
import { alertCases, ESCALATION_MS } from '@/lib/discover-case-alerts';
import type { ReportReason } from '@/lib/discover-case-words';
import type { NeedsChangesReason } from '@/lib/discover-reasons';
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
 * What an appeal about an inherited hold was opened for: the stored revision lists each source with the item that held it and how many hold
 * and release events that item had ("via:source:item:count,..."; "-" and 0 when the source was already gone; null when the case was opened for
 * the item's own hold, or for none). A Release of orphaned holds may lift only holds the case was opened for, and a hold is the one the case was
 * opened for only while its source item has had no hold or release since: the events of a deleted item stay, so the count can still be read.
 */
export function inheritedSources(heldRev: string | null): Array<{ source: string; item: string; count: number }> | null {
  if (!heldRev || !heldRev.startsWith('via:')) return null;
  return heldRev.slice(4).split(',').filter(Boolean).map((part) => {
    const [source, item, count] = part.split(':');
    return { source, item, count: Number(count) };
  });
}
async function coveredBy(db: Prisma.TransactionClient, heldRev: string | null, orphans: string[]) {
  const opened = inheritedSources(heldRev);
  if (opened === null) return false;
  for (const source of orphans) {
    const one = opened.find((entry) => entry.source === source);
    if (!one) return false;
    // A source that was already gone when the case was opened cannot have had a hold set or lifted since; one that was there must still be at
    // the count the case saw: a hold lifted and set again by somebody else is another hold
    if (one.item !== '-' && (await db.discoverEvent.count({ where: { itemId: one.item, kind: 'hold' } })) !== one.count) return false;
  }
  return true;
}
export const orphanToken = (sources: string[]) => createHash('sha256').update(sources.join(',')).digest('hex').slice(0, 24);

/** No case number, reporter, reason or copy of the report crosses the maker boundary, in either direction. */
export async function askForReview(itemId: string, ownerId: string) {
  const opened = await prisma.$transaction(async (tx) => {
    const reviewable = await reviewableListing(tx, itemId, ownerId);
    if (!reviewable) throw notFound();
    const { listingId, revision } = reviewable;
    // A person already said no to this finding on this version
    if (isRefusalRevision(revision) && (await keptOff(tx, await tx.discoverListing.findUniqueOrThrow({ where: { id: listingId } })))) {
      throw new DiscoverError('already_reviewed', 409, 'A person already looked at this version.');
    }
    // A report of the same person on the same listing is written under this lock (see reportListing): the check below for a case that is in
    // the way sees every report that has committed, and none can commit between that check and the write.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'discover-report-on:' + listingId}))`;
    // Which hold the item has now (see holdRevision) came from the same read as "a hold reaches it" (reviewableListing, under the sources' rows):
    // the case is made for it, and a request is a retry only while it is still the same one
    const now = new Date();
    const last = await tx.discoverCase.findFirst({
      where: { itemId, heldAt: { not: null } },
      orderBy: [{ heldAt: 'desc' }, { number: 'desc' }],
      select: { number: true, reviewAt: true, closedAt: true, heldRev: true, reporterId: true, listingId: true, reviewListingId: true },
    });
    // A request that is open stands for the hold it was made for: a double tap or a retried request is that. A hold set again since (a release
    // and a new hold from the listing tool, which does not touch the appeal) is a new hold and a new request, and so is a hold that reaches
    // a copy from an original that was released and held again.
    const sameHold = revision === null || refusalForms(revision).includes(last?.heldRev ?? '');
    if (last?.reviewAt && !last.closedAt && sameHold) {
      // The same request again. If the maker published a newer version meanwhile, the appeal is about that listing now: the queue and the lines a
      // Hold or Release writes name it. Nothing else moves (no second alert, the case stays as it was read).
      if ((last.reviewListingId ?? last.listingId) !== listingId) await tx.discoverCase.update({ where: { number: last.number }, data: { reviewListingId: listingId } });
      return null;
    }
    const reopen = { reviewAt: now, nextAlertAt: now, closedAt: null, acknowledgedAt: null, handledBy: null, heldAt: now, heldRev: revision, reviewListingId: listingId };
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
  /** The title of the listing an action on the case is about: the appeal's listing when there is one (a newer version), else the report's. */
  title: string | null;
  /** The listing an action on the case is about (the appeal's, else the report's): sent back with the action, so a tab that showed another one is refused. */
  listingId: string;
  /** The report's listing title when an appeal is about another listing: shown beside the title, so the two are told apart. */
  reportedTitle: string | null;
  reporterId: string | null;
  /** The reporter's choice: like their identity and note, it is not shown to the item's own maker (null then). */
  reason: ReportReason | 'review' | null;
  text: string | null;
  createdAt: Date;
  held: boolean;
  /** Set when the case is about holds that reach the item from items that are gone: what a Release of them is checked against. */
  orphan: string | null;
  /** The maker asks about a check that said no, and that is still the answer: the fixed reason it gave. A person can list it or keep it off. */
  refused: NeedsChangesReason | 'secret_found' | null;
  /** Where the refused version can be looked at (a page only). */
  openPath: string | null;
  reviewAt: Date | null;
  /** What the admin looked at: a later action on the case, or a later hold or release of the item, is refused (see handleCase). */
  heldAt: Date | null;
  holdGen: number;
};

// Same page size as listOnDiscover. Cases survive a deleted item, which can still be closed.
const PAGE = 24;
export async function openCases(adminId: string, before?: number) {
  const rows = await prisma.$queryRaw<Array<Omit<AdminCase, 'orphan'> & { openedFor: string | null }>>`
    SELECT c."number", c."item_id" AS "itemId", COALESCE(c."review_listing_id", c."listing_id") AS "listingId", COALESCE(la."shown_title", l."shown_title") AS "title",
      CASE WHEN c."review_listing_id" IS NOT NULL AND c."review_listing_id" <> c."listing_id" THEN l."shown_title" END AS "reportedTitle",
      -- A super admin may also be the maker. Hide both identity and free text when this is their
      -- own item, or when a deleted item no longer tells us whose it was.
      CASE WHEN COALESCE(a."owner_id", t."maker_id") <> ${adminId} THEN c."reporter_id" END AS "reporterId",
      CASE WHEN COALESCE(a."owner_id", t."maker_id") <> ${adminId} THEN c."text" END AS "text",
      CASE WHEN COALESCE(a."owner_id", t."maker_id") <> ${adminId} THEN c."reason" END AS "reason", c."created_at" AS "createdAt",
      c."review_at" AS "reviewAt", c."held_at" AS "heldAt", c."held_rev" AS "openedFor",
      (SELECT count(*)::int FROM "discover_events" e WHERE e."item_id" = c."item_id" AND e."kind" = 'hold') AS "holdGen",
      (c."held_rev" IS NOT NULL AND i."universe_hold" IS NOT NULL
        AND c."held_rev" = (SELECT count(*)::text FROM "discover_events" e WHERE e."item_id" = c."item_id" AND e."kind" = 'hold')) AS "held",
      CASE WHEN i."universe_hold" IS NULL AND c."held_rev" IN ('check:' || COALESCE(la."id", l."id") || ':' || COALESCE(la."epoch", l."epoch") || ':' || COALESCE(la."reason_code", l."reason_code"),
        'check:' || COALESCE(la."id", l."id") || ':' || COALESCE(la."epoch", l."epoch")) THEN
        CASE WHEN COALESCE(la."state", l."state") = 'needs_changes' THEN COALESCE(la."held_reason", l."held_reason")
          WHEN COALESCE(la."state", l."state") = 'cant_verify' AND COALESCE(la."reason_code", l."reason_code") = 'secret_found' THEN 'secret_found' END
      END AS "refused",
      CASE WHEN c."held_rev" LIKE 'check:%' AND i."artifact_id" IS NOT NULL
        THEN '/a/' || i."artifact_id" || '/v/' || COALESCE(la."version_number", l."version_number") END AS "openPath"
    FROM "discover_cases" c
    LEFT JOIN "discover_listings" l ON l."id" = c."listing_id"
    LEFT JOIN "discover_listings" la ON la."id" = c."review_listing_id"
    LEFT JOIN "discover_items" i ON i."id" = c."item_id"
    LEFT JOIN "artifacts" a ON a."id" = i."artifact_id"
    LEFT JOIN "brick_templates" t ON t."id" = i."brick_template_id"
    WHERE c."closed_at" IS NULL AND (${before ?? null}::int IS NULL OR c."number" < ${before ?? null}::int)
    ORDER BY c."number" DESC LIMIT ${PAGE + 1}`;
  const cases = await Promise.all(rows.slice(0, PAGE).map(async (row) => {
    const found = row.reviewAt && !row.held ? await reviewHoldSource(row.itemId) : null;
    const gone = found?.orphan ?? [];
    // Orphaned holds are offered only to a case that was opened for holds that reached the item from those pages: an appeal about the item's own
    // hold does not get authority over a hold from a page that is deleted later. They are offered whatever else reaches the item: a live source
    // is inspected beside them and its hold is not touched by lifting them.
    const orphan = gone.length && (await coveredBy(prisma, row.openedFor, gone)) ? orphanToken(gone) : null;
    const shown: Omit<typeof row, 'openedFor'> & { openedFor?: string | null } = { ...row };
    delete shown.openedFor;
    return { ...shown, held: row.held || orphan !== null, orphan, source: found?.source ?? null };
  }));
  return { cases, next: rows.length > PAGE ? rows[PAGE - 1].number : null };
}

export type CaseAction = 'hold' | 'release' | 'close';

/** What the admin's tab showed: the case's own marks, how many holds and releases the item had seen, and the orphan holds shown (if any). */
export type SeenCase = { reviewAt: Date | null; heldAt: Date | null; holdGen: number; orphan: string | null; listingId: string };

export async function handleCase(number: number, action: CaseAction, seen: SeenCase, adminId: string) {
  // The tab names the case as it read it. A case another admin held, closed or appealed since is not the same case, and neither is an item
  // whose hold was set, lifted or replaced since (holdGen, checked under the item's lock): nothing here is read from the database to fill in
  // what the tab did not see.
  const open = { number, closedAt: null, reviewAt: seen.reviewAt, heldAt: seen.heldAt };
  const asked = await prisma.discoverCase.findFirst({ where: open, select: { listingId: true, reviewListingId: true, itemId: true, heldRev: true } });
  if (!asked) throw notFound();
  // Hold and Release, and the lines they write, are about the listing the appeal was made for (a newer version has another one), not the report's
  const found = { itemId: asked.itemId, listingId: asked.reviewListingId ?? asked.listingId };
  // The listing the tab showed is the listing the action is about: an owner who asked again after publishing a newer version moved the appeal
  // without moving the marks above, so the target is a mark of its own (and part of every write below)
  if (found.listingId !== seen.listingId) throw new DiscoverError('changed', 409, 'The listing this case is about changed. Look again.');
  const where = { ...open, OR: [{ reviewListingId: seen.listingId }, { reviewListingId: null, listingId: seen.listingId }] };
  const now = new Date();
  // A hold made here is the hold the case is about: the case carries its revision (how many holds and releases the item has had by then).
  const record = async (tx: Prisma.TransactionClient) => {
    const heldRev = action === 'hold' ? String(await tx.discoverEvent.count({ where: { itemId: found.itemId, kind: 'hold' } })) : undefined;
    const { count } = await tx.discoverCase.updateMany({
      where,
      data: {
        acknowledgedAt: now, handledBy: adminId, nextAlertAt: null,
        ...(action === 'hold' ? { heldAt: now, heldRev } : { closedAt: now }),
      },
    });
    if (!count) throw notFound();
  };
  try {
    if (action === 'hold') {
      // The reporter's reason and note are private. Send only the existing fixed policy code to the listing.
      await holdListing(found.listingId, 'policy', adminId, now, record, expectHoldCount(seen.holdGen));
    } else if (action === 'release' && isRefusalRevision(asked.heldRev)) {
      // A check said no and a person says yes: listed only if that no is still the answer there is
      if (!seen.heldAt || !(await approveRefused(found.listingId, asked.heldRev, adminId, record))) throw new DiscoverError('changed', 409, 'What the check refused is not what is there now. Look again.');
    } else if (action === 'release') {
      // Under the item's lock, before anything is written, and for exactly what the queue showed. A case about the item's own hold lifts that
      // hold and nothing else: it must still be the hold the case was made for (a case of a replaced hold cannot lift its replacement, even from
      // a tab that has just looked again). A case about holds inherited from items that are gone lifts those, and only those, and only the ones
      // the tab was shown.
      const shown: ExpectHold = async (tx, itemId) => {
        if (seen.orphan !== null) {
          const gone = await orphanSources(tx, itemId);
          if (orphanToken(gone) !== seen.orphan) throw new DiscoverError('changed', 409, 'The holds that reach this item changed. Look again.');
          const mine = await tx.discoverCase.findUnique({ where: { number }, select: { heldRev: true } });
          if (!(await coveredBy(tx, mine?.heldRev ?? null, gone))) throw new DiscoverError('changed', 409, 'This case is about a hold that is not the hold there is now. Look again.');
          return;
        }
        await expectHoldCount(seen.holdGen)(tx, itemId);
        const mine = await tx.discoverCase.findUnique({ where: { number }, select: { heldRev: true } });
        const hold = await holdRevision(tx, itemId);
        if (!mine?.heldRev || mine.heldRev !== hold) throw new DiscoverError('changed', 409, 'This case is about a hold that is not the hold there is now. Look again.');
      };
      if (!seen.heldAt || !(await releaseHold(found.listingId, adminId, undefined, record, shown, seen.orphan !== null ? 'orphans' : 'own', seen.orphan !== null ? (sources) => orphanToken(sources) === seen.orphan : undefined))) throw notFound();
    } else if (seen.reviewAt && isRefusalRevision(asked.heldRev)) {
      // "Keep it off": remembered, so that the maker is told a person looked and the same finding is not asked about again
      await keepRefused(found.listingId, asked.heldRev, adminId, record);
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

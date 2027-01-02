import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { bannedSql } from '@/lib/discover';

/**
 * The one message a maker's Brick sends when a check says no to a page (Share panel board 5A): fixed words, no model.
 * Orbit only says whom to tell and about what; the bot server says it in that person's private chat with that Brick.
 *
 * A "no" is queued as a `notice` line in the Discover log by the step that answers the check (lib/discover). It is
 * offered here only while it is still the answer for the published version, and once for each version: the claim is kept
 * in brick_report_notices (a plain key, lease and sent time), under a key of this feature's own.
 */

/** How long a claim stands before it is offered again. */
export const NOTICE_LEASE_MS = 2 * 60 * 1000;

export interface DiscoverNotice {
  key: string;
  botId: string;
  /** The maker's chat address. */
  address: string;
  /** The private chat the page was made in; absent when it was not made in one (never a nearby chat). */
  room?: string;
  artifactId: string;
  version: number;
  reason: string;
  title: string;
}

export async function claimDiscoverNotice(now: Date = new Date()): Promise<DiscoverNotice | null> {
  const lease = new Date(now.getTime() + NOTICE_LEASE_MS);
  const rows = await prisma.$queryRaw<Array<Omit<DiscoverNotice, 'room'> & { room: string | null }>>(Prisma.sql`
    WITH eligible AS (
      SELECT encode(sha256(convert_to('discover|' || l."id" || '|' || u."id", 'UTF8')), 'hex') AS "key",
             a."maker_bot_id" AS "botId", u."matrix_chat_id" AS "address",
             CASE WHEN a."chat_kind" = 'dm' THEN a."chat_ref" END AS "room",
             a."id" AS "artifactId", l."version_number" AS "version", l."reason_code" AS "reason", l."shown_title" AS "title",
             e."created_at" AS "since"
      FROM "discover_events" e
      JOIN "discover_listings" l ON l."id" = e."listing_id" AND l."item_id" = e."item_id"
        AND ((l."state" = 'needs_changes' AND l."held_reason" = l."reason_code") OR (l."state" = 'cant_verify' AND l."reason_code" = 'secret_found'))
      JOIN "discover_items" i ON i."id" = l."item_id" AND i."on_discover" AND i."universe_hold" IS NULL
      JOIN "artifacts" a ON a."id" = i."artifact_id" AND a."published_version" = l."version_number"
        AND a."open_scope" IN ('link', 'public') AND (a."expires_at" IS NULL OR a."expires_at" > ${now})
        -- The answer is about this publication and its title (an older Orbit can change either before Discover catches up)
        AND l."shown_title" = COALESCE(a."published_title", a."title")
        AND l."gate_gen" = COALESCE((SELECT g."gen" FROM "discover_gates" g WHERE g."kind" = 'artifact' AND g."subject_id" = a."id"), 0)
      JOIN "users" u ON u."id" = a."owner_id" AND u."matrix_chat_id" IS NOT NULL
      JOIN "bots" b ON b."id" = a."maker_bot_id" AND b."deleted_at" IS NULL AND b."gone_at" IS NULL
      WHERE e."kind" = 'notice'
        AND NOT ${bannedSql(Prisma.sql`a."owner_id"`, now)}
        -- A person already looked at this finding and kept it off: the maker has their answer (as lib/discover keptOff)
        AND NOT EXISTS (SELECT 1 FROM "discover_events" r WHERE r."item_id" = l."item_id" AND r."listing_id" = l."id" AND r."kind" = 'review'
          AND r."data"->>'reason' = l."reason_code")
        -- The maker already asked a person about this answer (same words as lib/discover refusalForms)
        AND NOT EXISTS (SELECT 1 FROM "discover_cases" c WHERE c."item_id" = l."item_id" AND c."closed_at" IS NULL
          AND c."review_at" IS NOT NULL AND c."held_rev" IN ('check:' || l."id" || ':' || l."epoch" || ':' || l."reason_code", 'check:' || l."id" || ':' || l."epoch"))
    ), candidate AS (
      SELECT e.* FROM eligible e LEFT JOIN "brick_report_notices" h ON h."key" = e."key"
      WHERE h."key" IS NULL OR (h."sent_at" IS NULL AND h."lease" <= ${now})
      -- Never offered first, then the longest waiting: ones that cannot be said just now never hold up the rest
      ORDER BY h."lease" NULLS FIRST, e."since" LIMIT 1
    ), claimed AS (
      INSERT INTO "brick_report_notices" ("key", "lease") SELECT "key", ${lease} FROM candidate
      ON CONFLICT ("key") DO UPDATE SET "lease" = EXCLUDED."lease"
      WHERE "brick_report_notices"."sent_at" IS NULL AND "brick_report_notices"."lease" <= ${now}
      RETURNING "key"
    )
    SELECT "key", "botId", "address", "room", "artifactId", "version", "reason", "title"
    FROM candidate JOIN claimed USING ("key")`);
  if (!rows[0]) return null;
  const { room, ...notice } = rows[0];
  return { ...notice, ...(room ? { room } : {}) };
}

/** Said, or there is nowhere to say it: it is not offered again. */
export async function discoverNoticeDone(key: string): Promise<void> {
  await prisma.brickReportNotice.updateMany({ where: { key, sentAt: null }, data: { sentAt: new Date() } });
}

-- The reason a check came to no answer is now told apart (lib/discover-reasons.ts): what was not read, or a possible key.
SET lock_timeout = '5s';

ALTER TABLE "discover_listings" DROP CONSTRAINT "discover_listings_reason";
ALTER TABLE "discover_listings" ADD CONSTRAINT "discover_listings_reason" CHECK ("reason_code" IS NULL OR "reason_code" IN (
  'policy', 'does_not_load', 'cover_mismatch', 'details_missing',
  'check_unavailable', 'coverage_missing', 'too_large',
  'partly_read_code', 'partly_read_embed', 'partly_read_long', 'secret_found',
  'owner_off', 'unpublished', 'access_narrowed', 'new_version', 'unavailable'));

-- Versions refused before this have no stored cause. None is made up: they are asked again. "We could not finish checking it" is what
-- the check engine already retries by itself, with its usual wait and limits, and the new check records the cause.
-- Only the check's own doubt is moved: a finding stays, and so does anything a person has touched (a hold, or a case about a hold).
UPDATE "discover_listings" AS l
SET "state" = 'cant_verify', "reason_code" = 'check_unavailable', "held_reason" = NULL, "check_queued_at" = NULL, "asked_gen" = NULL,
    "listed_at" = NULL, "updated_at" = CURRENT_TIMESTAMP
WHERE (
    (l."state" = 'cant_verify' AND l."reason_code" = 'coverage_missing')
    OR (
      l."state" = 'needs_changes' AND l."reason_code" = 'policy'
      AND EXISTS (
        SELECT 1 FROM "decision_receipts" r
        WHERE r."subject_ref" = 'l:' || l."id" AND r."fingerprint" LIKE l."epoch"::text || '.%' AND r."applied"
          AND r."verdict"->>'kind' = 'not_listed' AND r."verdict"->>'reasonCode' = 'doubt')
      AND NOT EXISTS (
        SELECT 1 FROM "decision_receipts" r
        WHERE r."subject_ref" = 'l:' || l."id" AND r."fingerprint" LIKE l."epoch"::text || '.%'
          AND r."verdict"->>'kind' = 'not_listed' AND r."verdict"->>'reasonCode' <> 'doubt')
    )
  )
  AND NOT EXISTS (SELECT 1 FROM "discover_events" e WHERE e."item_id" = l."item_id" AND e."kind" = 'hold')
  AND NOT EXISTS (SELECT 1 FROM "discover_cases" c WHERE c."item_id" = l."item_id" AND c."held_at" IS NOT NULL);

RESET lock_timeout;

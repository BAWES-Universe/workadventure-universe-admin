-- A card can also close because its App was signed in again (lib/bot-actions.ts endApprovalsForSignIn).
SET lock_timeout = '5s';

ALTER TABLE "bot_action_requests" DROP CONSTRAINT "bot_action_requests_values";
ALTER TABLE "bot_action_requests" ADD CONSTRAINT "bot_action_requests_values" CHECK (
  "status" IN ('waiting', 'approved', 'running', 'done', 'failed', 'couldntConfirm', 'closed')
  AND "heading" IN ('looksUp', 'makesNew', 'changesThings', 'deletesOrSends')
  AND ("closed_reason" IS NULL OR "closed_reason" IN ('declined', 'superseded', 'expired', 'stale', 'cancelled', 'revoked', 'signed_in_again'))
  AND (("status" = 'closed') = ("closed_reason" IS NOT NULL))
  AND ("status" NOT IN ('done', 'failed', 'closed') OR "finished_at" IS NOT NULL)
  AND ("status" NOT IN ('approved', 'running') OR "start_by" IS NOT NULL)
  AND "revision" >= 1
);

-- An App connected by its link is no longer asked who is signed in (lib/app-account.ts): what was read about one is forgotten.
UPDATE "app_connections" SET "account_address" = NULL, "account_checked_at" = NULL
WHERE "source" IS DISTINCT FROM 'ready_made' AND "source" IS DISTINCT FROM 'github' AND ("account_address" IS NOT NULL OR "account_checked_at" IS NOT NULL);

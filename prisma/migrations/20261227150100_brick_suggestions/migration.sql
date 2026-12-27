SET lock_timeout = '5s';
BEGIN;
-- A suggestion a person read and sent (approved item 39): a case of its own (code 's:...'), with what would change, and what the
-- team writes when it is live. "Remember this as mine" keeps the sender's account id on the note, so they can be told once.
ALTER TABLE "brick_report_problems" ADD COLUMN "detail" VARCHAR(280) NOT NULL DEFAULT '',
    ADD COLUMN "now_words" VARCHAR(120), ADD COLUMN "try_link" VARCHAR(300);
ALTER TABLE "brick_report_notes" ADD COLUMN "suggester" TEXT;
CREATE INDEX "brick_report_notes_suggester_idx" ON "brick_report_notes" ("suggester") WHERE "suggester" IS NOT NULL;
-- A suggestion has no GitHub issue (its words are never published), so it needs only the release to be Fixed. Every other coded case
-- keeps the rule of 20261218120000_brick_report_cases.
ALTER TABLE "brick_report_problems" DROP CONSTRAINT "brick_report_problems_fixed_needs_evidence";
ALTER TABLE "brick_report_problems" ADD CONSTRAINT "brick_report_problems_fixed_needs_evidence"
    CHECK ("code" = ''
        OR ("code" LIKE 's:%' AND ("state" <> 'fixed' OR "release" IS NOT NULL))
        OR ("code" NOT LIKE 's:%' AND ("state" NOT IN ('working', 'fixed') OR "issue" IS NOT NULL) AND ("state" <> 'fixed' OR "release" IS NOT NULL)));
COMMIT;
RESET lock_timeout;

BEGIN;
SET LOCAL lock_timeout = '5s';

-- What each check slot has spent on live and watching calls, and how often a paid answer that was rejected is asked
-- for again (null: the standard number). committed_micros is every maximum reserved for a paid call, corrected to the
-- measured charge when the call settles; a call that never settled (a crash) stays counted at its maximum.
-- What may be spent is one monthly amount for all slots together (decision_month).
CREATE TABLE "decision_spend" (
    "slot" VARCHAR(30) NOT NULL,
    "committed_micros" BIGINT NOT NULL DEFAULT 0,
    "paid_reject_retries" INTEGER,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "decision_spend_pkey" PRIMARY KEY ("slot"),
    CONSTRAINT "decision_spend_committed_nonnegative" CHECK ("committed_micros" >= 0),
    CONSTRAINT "decision_spend_retries_nonnegative" CHECK ("paid_reject_retries" IS NULL OR "paid_reject_retries" >= 0)
);

-- Counting the paid answers that were rejected, per version of one thing, reads the log by what was checked.
CREATE INDEX "decision_logs_slot_subject_ref_idx" ON "decision_logs"("slot", "subject_ref");

COMMIT;

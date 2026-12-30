BEGIN;
SET LOCAL lock_timeout = '5s';

-- What Live and watching checks may spend, per slot. A slot has no row until a super admin types a budget:
-- no row, or no budget, means no paid check is ever made. committed_micros is every maximum reserved for a
-- paid call, corrected to the measured charge when the call settles; a call that never settled (a crash)
-- stays counted at its maximum. Nothing is ever refunded by code.
CREATE TABLE "decision_spend" (
    "slot" VARCHAR(30) NOT NULL,
    "limit_micros" BIGINT,
    "committed_micros" BIGINT NOT NULL DEFAULT 0,
    "paid_reject_retries" INTEGER,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "decision_spend_pkey" PRIMARY KEY ("slot"),
    CONSTRAINT "decision_spend_limit_positive" CHECK ("limit_micros" IS NULL OR "limit_micros" > 0),
    CONSTRAINT "decision_spend_committed_nonnegative" CHECK ("committed_micros" >= 0),
    CONSTRAINT "decision_spend_retries_nonnegative" CHECK ("paid_reject_retries" IS NULL OR "paid_reject_retries" >= 0)
);

-- Counting the paid answers that were rejected, per version of one thing, reads the log by what was checked.
CREATE INDEX "decision_logs_slot_subject_ref_idx" ON "decision_logs"("slot", "subject_ref");

COMMIT;

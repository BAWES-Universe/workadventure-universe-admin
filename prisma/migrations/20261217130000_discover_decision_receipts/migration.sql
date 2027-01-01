BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE "decision_receipts" (
    "job_id" TEXT NOT NULL,
    "slot" VARCHAR(30) NOT NULL,
    "subject_ref" VARCHAR(120) NOT NULL,
    "fingerprint" VARCHAR(120) NOT NULL,
    "claim" INTEGER NOT NULL,
    "verdict" JSONB NOT NULL,
    "applied" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "decision_receipts_pkey" PRIMARY KEY ("job_id")
);

CREATE UNIQUE INDEX "decision_receipts_subject_ref_fingerprint_slot_key" ON "decision_receipts"("subject_ref", "fingerprint", "slot");

COMMIT;

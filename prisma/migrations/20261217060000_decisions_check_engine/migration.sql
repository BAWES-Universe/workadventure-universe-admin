-- Universe AI "Decisions" (Discover check, Picture check): the slots, their numbered settings, the changes made to them, the checks waiting or done, and the restricted log (no content). Nothing is read or written by anything until a super admin sets a route.
-- CreateTable
CREATE TABLE "decision_slots" (
    "slot" VARCHAR(30) NOT NULL,
    "live_revision_id" TEXT,
    "candidate_revision_id" TEXT,
    "previous_live_revision_id" TEXT,
    "generation" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "decision_slots_pkey" PRIMARY KEY ("slot")
);

-- CreateTable
CREATE TABLE "decision_revisions" (
    "id" TEXT NOT NULL,
    "slot" VARCHAR(30) NOT NULL,
    "number" INTEGER NOT NULL,
    "state" VARCHAR(20) NOT NULL,
    "provider_id" TEXT NOT NULL,
    "protocol" VARCHAR(30) NOT NULL,
    "model" VARCHAR(200) NOT NULL,
    "policy_version" VARCHAR(40) NOT NULL,
    "fallback" JSONB,
    "capabilities" JSONB,
    "validation" JSONB,
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "validated_at" TIMESTAMP(3),
    "validating_since" TIMESTAMP(3),

    CONSTRAINT "decision_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "decision_events" (
    "id" TEXT NOT NULL,
    "slot" VARCHAR(30) NOT NULL,
    "revision_id" TEXT,
    "action" VARCHAR(30) NOT NULL,
    "actor_id" TEXT,
    "evidence" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "decision_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "decision_jobs" (
    "id" TEXT NOT NULL,
    "slot" VARCHAR(30) NOT NULL,
    "mode" VARCHAR(10) NOT NULL,
    "subject_ref" VARCHAR(120) NOT NULL,
    "fingerprint" VARCHAR(120) NOT NULL,
    "dedupe_key" VARCHAR(400) NOT NULL,
    "revision_id" TEXT,
    "status" VARCHAR(10) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "claim" INTEGER NOT NULL DEFAULT 0,
    "verdict" JSONB,
    "run_after" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "decision_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "decision_logs" (
    "id" TEXT NOT NULL,
    "job_id" TEXT NOT NULL,
    "slot" VARCHAR(30) NOT NULL,
    "revision_id" TEXT,
    "mode" VARCHAR(10) NOT NULL,
    "subject_ref" VARCHAR(120) NOT NULL,
    "verdict" VARCHAR(20) NOT NULL,
    "reason_code" VARCHAR(60) NOT NULL,
    "provider" VARCHAR(100),
    "model" VARCHAR(200),
    "usage" JSONB,
    "latency_ms" INTEGER,
    "error_code" VARCHAR(60),
    "used_fallback" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "decision_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "decision_revisions_slot_state_idx" ON "decision_revisions"("slot", "state");

-- CreateIndex
CREATE UNIQUE INDEX "decision_revisions_slot_number_key" ON "decision_revisions"("slot", "number");

-- CreateIndex
CREATE INDEX "decision_events_slot_created_at_idx" ON "decision_events"("slot", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "decision_jobs_dedupe_key_key" ON "decision_jobs"("dedupe_key");

-- CreateIndex
CREATE INDEX "decision_jobs_slot_status_run_after_idx" ON "decision_jobs"("slot", "status", "run_after");

-- CreateIndex
CREATE INDEX "decision_logs_job_id_idx" ON "decision_logs"("job_id");

-- CreateIndex
CREATE INDEX "decision_logs_slot_created_at_idx" ON "decision_logs"("slot", "created_at");


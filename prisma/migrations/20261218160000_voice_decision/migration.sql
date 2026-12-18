-- Bound the wait for the lock on the existing Decisions table. Every statement is safe to run again, so a deploy that failed half way can be run again.
SET lock_timeout = '5s';

ALTER TABLE "decision_revisions" ADD COLUMN IF NOT EXISTS "voice_calibration" JSONB;

RESET lock_timeout;

CREATE TABLE IF NOT EXISTS "voice_decision_logs" (
    "id" TEXT PRIMARY KEY,
    "revision_id" TEXT,
    "outcome" VARCHAR(10) NOT NULL CHECK ("outcome" IN ('send', 'clear', 'review')),
    "reason" VARCHAR(30) NOT NULL CHECK ("reason" IN ('addressed', 'not_addressed', 'uncertain',
        'no_live_route', 'route_changed', 'timeout', 'invalid_result', 'unavailable', 'uncalibrated', 'limit')),
    "score" DOUBLE PRECISION CHECK ("score" BETWEEN 0 AND 1),
    "latency_ms" INTEGER NOT NULL CHECK ("latency_ms" >= 0),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "voice_decision_logs_created_at_idx" ON "voice_decision_logs"("created_at");

CREATE TABLE IF NOT EXISTS "voice_call_counts" (
    "window_start" TIMESTAMP(3) PRIMARY KEY,
    "n" INTEGER NOT NULL CHECK ("n" >= 0)
);

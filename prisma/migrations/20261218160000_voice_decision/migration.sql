-- Bound the wait for the lock on the existing Decisions table. Every statement is safe to run again, so a deploy that failed half way can be run again.
SET lock_timeout = '5s';

ALTER TABLE "decision_revisions" ADD COLUMN IF NOT EXISTS "calibration" JSONB;

RESET lock_timeout;

CREATE TABLE IF NOT EXISTS "voice_decision_logs" (
    "id" TEXT PRIMARY KEY,
    "revision_id" TEXT,
    "outcome" VARCHAR(10) NOT NULL CHECK ("outcome" IN ('send', 'clear', 'review')),
    "reason" VARCHAR(30) NOT NULL CHECK ("reason" IN ('addressed', 'not_addressed', 'uncertain',
        'no_live_route', 'route_changed', 'timeout', 'invalid_result', 'unavailable', 'uncalibrated', 'limit',
        -- Why a check could not be made or used (lib/decisions/voice.ts VOICE_CAUSES)
        'key_refused', 'no_credit', 'provider_busy', 'provider_error', 'request_refused', 'no_answer', 'other_model', 'model_changed',
        'model_stopped', 'minute_limit', 'month_limit', 'amount_not_set', 'books_busy')),
    "score" DOUBLE PRECISION CHECK ("score" BETWEEN 0 AND 1),
    "latency_ms" INTEGER NOT NULL CHECK ("latency_ms" >= 0),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "voice_decision_logs_created_at_idx" ON "voice_decision_logs"("created_at");

CREATE TABLE IF NOT EXISTS "voice_call_counts" (
    "window_start" TIMESTAMP(3) PRIMARY KEY,
    "n" INTEGER NOT NULL CHECK ("n" >= 0)
);

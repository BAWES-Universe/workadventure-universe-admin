-- Bound the wait for the lock on the existing Decisions table.
SET lock_timeout = '5s';

ALTER TABLE "decision_revisions" ADD COLUMN "voice_calibration" JSONB;

RESET lock_timeout;

CREATE TABLE "voice_decision_logs" (
    "id" TEXT PRIMARY KEY,
    "revision_id" TEXT,
    "outcome" VARCHAR(10) NOT NULL CHECK ("outcome" IN ('send', 'clear', 'review')),
    "reason" VARCHAR(30) NOT NULL CHECK ("reason" IN ('addressed', 'not_addressed', 'uncertain',
        'no_live_route', 'route_changed', 'timeout', 'invalid_result', 'unavailable', 'uncalibrated')),
    "score" DOUBLE PRECISION CHECK ("score" BETWEEN 0 AND 1),
    "latency_ms" INTEGER NOT NULL CHECK ("latency_ms" >= 0)
);

-- Decision models added from Orbit: their own table (never a chat provider a Brick can pick), and the second yes before a
-- Candidate may watch real items. New tables and two nullable columns; every statement can run again after a stop half way.
SET lock_timeout = '5s';

ALTER TABLE "decision_slots" ADD COLUMN IF NOT EXISTS "watch_revision_id" TEXT;
ALTER TABLE "decision_jobs" ADD COLUMN IF NOT EXISTS "first_answer" JSONB;

RESET lock_timeout;

CREATE TABLE IF NOT EXISTS "decision_connections" (
  "id" TEXT NOT NULL,
  "company" VARCHAR(20) NOT NULL,
  "model" VARCHAR(200) NOT NULL,
  "name" VARCHAR(200) NOT NULL,
  "url" TEXT NOT NULL,
  "api_key_encrypted" TEXT NOT NULL,
  "key_last4" VARCHAR(4) NOT NULL,
  "price_in" DOUBLE PRECISION NOT NULL,
  "price_out" DOUBLE PRECISION NOT NULL,
  "image" BOOLEAN NOT NULL DEFAULT false,
  "terms_seen" VARCHAR(10) NOT NULL,
  "overcharged_at" TIMESTAMP(3),
  "created_by_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "decision_connections_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "decision_connections_company_model_url_key" ON "decision_connections"("company", "model", "url");

-- The one amount all decision checks together may spend in a calendar month (UTC). One row, made when a super admin first
-- types it; no row or no amount means no paid check is ever made. Each call reserves its most possible cost here, in one
-- conditional update, before it is sent.
CREATE TABLE IF NOT EXISTS "decision_month" (
  "id" VARCHAR(10) NOT NULL,
  "limit_micros" BIGINT CHECK ("limit_micros" IS NULL OR "limit_micros" > 0),
  "period" VARCHAR(7),
  "committed_micros" BIGINT NOT NULL DEFAULT 0 CHECK ("committed_micros" >= 0),
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "decision_month_pkey" PRIMARY KEY ("id")
);

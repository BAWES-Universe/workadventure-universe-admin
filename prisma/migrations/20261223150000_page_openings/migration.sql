-- Opening a page before it is checked (tools/page-opener): what one opening gave, and how pages are opened. Two new tables;
-- every statement can run again after a stop half way.

CREATE TABLE IF NOT EXISTS "page_openings" (
  "subject_ref" VARCHAR(120) NOT NULL,
  "fingerprint" VARCHAR(120) NOT NULL,
  "status" VARCHAR(20) NOT NULL CHECK ("status" IN ('static', 'pending', 'ready', 'unverifiable', 'done')),
  "cause" VARCHAR(40),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "claim" INTEGER NOT NULL DEFAULT 0,
  "run_after" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lease_until" TIMESTAMP(3),
  "words" TEXT,
  "pictures" JSONB,
  "covered" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "page_openings_pkey" PRIMARY KEY ("subject_ref", "fingerprint")
);

CREATE INDEX IF NOT EXISTS "page_openings_status_run_after_idx" ON "page_openings"("status", "run_after");

CREATE TABLE IF NOT EXISTS "page_opener_settings" (
  "id" VARCHAR(10) NOT NULL,
  "load_seconds" INTEGER,
  "later_seconds" INTEGER,
  "at_once" INTEGER,
  "max_page_mb" INTEGER,
  "max_pictures" INTEGER,
  "max_text_kb" INTEGER,
  "retries" INTEGER,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "page_opener_settings_pkey" PRIMARY KEY ("id")
);

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "app_use_outcomes" ADD COLUMN "provider_call_id" VARCHAR(255);
CREATE INDEX "app_use_outcomes_provider_provider_call_id_idx"
    ON "app_use_outcomes" ("provider", "provider_call_id");

CREATE TABLE "app_use_resolutions" (
    "event_id" VARCHAR(255) NOT NULL,
    "action" VARCHAR(10) NOT NULL CHECK ("action" IN ('settle', 'release')),
    "evidence" VARCHAR(16) NOT NULL CHECK ("evidence" IN ('reply', 'receipt', 'report')),
    "recorded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "app_use_resolutions_pkey" PRIMARY KEY ("event_id")
);

COMMIT;

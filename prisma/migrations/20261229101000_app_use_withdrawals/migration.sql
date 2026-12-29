CREATE TABLE "app_use_withdrawals" (
    "attempt_id" UUID NOT NULL,
    "recorded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "app_use_withdrawals_pkey" PRIMARY KEY ("attempt_id")
);

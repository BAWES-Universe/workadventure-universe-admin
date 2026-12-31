-- When a creation was pinned, so the one pinned last is at the top of its maker's page. Nullable and without a default: no row is rewritten.
SET LOCAL lock_timeout = '5s';
ALTER TABLE "daily_profile_pins" ADD COLUMN "pinned_at" TIMESTAMP(3);

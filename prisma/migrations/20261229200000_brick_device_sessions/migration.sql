-- The owner's OK after a restart: whether a link needs it, the session key a token was made with, and each run of a
-- device that asks or has been let in. Only digests are kept. New, empty or nearly empty tables: nothing to move.
ALTER TABLE "brick_devices" ADD COLUMN "needs_ok" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "brick_devices" ADD COLUMN "let_in_key_digest" VARCHAR(64);
ALTER TABLE "brick_device_tokens" ADD COLUMN "session_key_digest" VARCHAR(64);

CREATE TABLE "brick_device_sessions" (
  "id" TEXT NOT NULL,
  "device_id" TEXT NOT NULL,
  "key_digest" VARCHAR(64) NOT NULL,
  "link_number" INTEGER NOT NULL,
  "state" VARCHAR(8) NOT NULL,
  "code_digest" VARCHAR(64),
  "wrong_tries" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expires_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "brick_device_sessions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "brick_device_sessions_device_id_key_digest_key" ON "brick_device_sessions" ("device_id", "key_digest");
CREATE INDEX "brick_device_sessions_expires_at_idx" ON "brick_device_sessions" ("expires_at");
ALTER TABLE "brick_device_sessions" ADD CONSTRAINT "brick_device_sessions_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "brick_devices" ("id") ON DELETE CASCADE ON UPDATE CASCADE;

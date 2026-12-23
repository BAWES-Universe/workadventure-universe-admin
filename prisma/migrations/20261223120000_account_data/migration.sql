-- Download my data and delete my account (Orbit #508, #509). Five new tables and two nullable columns. No row is changed.
-- The foreign keys to "users" and the two new columns take short locks on "users" and "bans": give up after 5 s rather than
-- queue every sign-in behind a long transaction (nothing is applied then; run the deploy again).
SET lock_timeout = '5s';


-- AlterTable
ALTER TABLE "bans" ADD COLUMN     "sign_in_code" TEXT;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "sessions_ended_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "account_confirmations" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "purpose" VARCHAR(10) NOT NULL,
    "session" VARCHAR(64) NOT NULL,
    "state" VARCHAR(64) NOT NULL,
    "nonce" VARCHAR(64) NOT NULL,
    "code_verifier" VARCHAR(128) NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmed_at" TIMESTAMP(3),
    "proof_hash" VARCHAR(64),
    "used_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "account_confirmations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "account_deletions" (
    "user_id" TEXT NOT NULL,
    "messages" VARCHAR(5) NOT NULL,
    "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "due_at" TIMESTAMP(3) NOT NULL,
    "status" VARCHAR(8) NOT NULL DEFAULT 'waiting',
    "paused" JSONB NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_try_at" TIMESTAMP(3),
    "last_error" VARCHAR(200),

    CONSTRAINT "account_deletions_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "account_files" (
    "user_id" TEXT NOT NULL,
    "status" VARCHAR(7) NOT NULL,
    "storage_key" VARCHAR(255),
    "bytes" INTEGER,
    "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "made_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_try_at" TIMESTAMP(3),

    CONSTRAINT "account_files_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "erased_accounts" (
    "code" VARCHAR(64) NOT NULL,
    "messages" VARCHAR(5) NOT NULL,
    "erased_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "erased_accounts_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "account_cleanups" (
    "id" TEXT NOT NULL,
    "code" VARCHAR(64) NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "payload" JSONB NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_try_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" VARCHAR(200),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "done_at" TIMESTAMP(3),

    CONSTRAINT "account_cleanups_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "account_confirmations_state_key" ON "account_confirmations"("state");

-- CreateIndex
CREATE INDEX "account_confirmations_user_id_idx" ON "account_confirmations"("user_id");

-- CreateIndex
CREATE INDEX "account_confirmations_expires_at_idx" ON "account_confirmations"("expires_at");

-- CreateIndex
CREATE INDEX "account_deletions_status_due_at_idx" ON "account_deletions"("status", "due_at");

-- CreateIndex
CREATE INDEX "account_cleanups_done_at_next_try_at_idx" ON "account_cleanups"("done_at", "next_try_at");

-- CreateIndex
CREATE INDEX "bans_sign_in_code_idx" ON "bans"("sign_in_code");

-- AddForeignKey
ALTER TABLE "account_confirmations" ADD CONSTRAINT "account_confirmations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "account_deletions" ADD CONSTRAINT "account_deletions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "account_files" ADD CONSTRAINT "account_files_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

SET lock_timeout = 0;

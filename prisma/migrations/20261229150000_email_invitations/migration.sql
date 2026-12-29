-- Invitations to a universe by email. New tables and two nullable or defaulted columns: nothing existing changes.
SET lock_timeout = '5s';

ALTER TABLE "users" ADD COLUMN "sign_in_email" TEXT;
ALTER TABLE "users" ADD COLUMN "sign_in_email_verified" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "email_invitations" (
    "id" TEXT NOT NULL,
    "universe_id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "invited_by_user_id" TEXT NOT NULL,
    "role_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "all_worlds" BOOLEAN NOT NULL DEFAULT false,
    "world_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "message" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "token_hash" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "claimed_by_user_id" TEXT,
    "responded_at" TIMESTAMP(3),
    "delivery_failed_at" TIMESTAMP(3),
    "provider_message_id" TEXT,
    "reported_at" TIMESTAMP(3),
    "report_reason" TEXT,

    CONSTRAINT "email_invitations_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "email_sends" (
    "id" TEXT NOT NULL,
    "inviter_id" TEXT NOT NULL,
    "universe_id" TEXT NOT NULL,
    "email_hash" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_sends_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "email_opt_outs" (
    "email_hash" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_opt_outs_pkey" PRIMARY KEY ("email_hash")
);

CREATE UNIQUE INDEX "email_invitations_token_hash_key" ON "email_invitations"("token_hash");
CREATE UNIQUE INDEX "email_invitations_one_waiting" ON "email_invitations"("universe_id", "email") WHERE "status" = 'pending';
CREATE INDEX "email_invitations_universe_id_status_idx" ON "email_invitations"("universe_id", "status");
CREATE INDEX "email_invitations_email_idx" ON "email_invitations"("email");
CREATE INDEX "email_invitations_claimed_by_user_id_idx" ON "email_invitations"("claimed_by_user_id");
CREATE INDEX "email_invitations_provider_message_id_idx" ON "email_invitations"("provider_message_id");
CREATE INDEX "email_sends_inviter_id_created_at_idx" ON "email_sends"("inviter_id", "created_at");
CREATE INDEX "email_sends_universe_id_created_at_idx" ON "email_sends"("universe_id", "created_at");
CREATE INDEX "email_sends_email_hash_created_at_idx" ON "email_sends"("email_hash", "created_at");

ALTER TABLE "email_invitations" ADD CONSTRAINT "email_invitations_universe_id_fkey" FOREIGN KEY ("universe_id") REFERENCES "universes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "email_invitations" ADD CONSTRAINT "email_invitations_invited_by_user_id_fkey" FOREIGN KEY ("invited_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "email_invitations" ADD CONSTRAINT "email_invitations_claimed_by_user_id_fkey" FOREIGN KEY ("claimed_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

RESET lock_timeout;

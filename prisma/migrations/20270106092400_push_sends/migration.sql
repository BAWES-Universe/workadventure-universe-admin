-- A delivery slot and the outstanding devices for each friend notification (game #863).
-- The foreign key locks "users" while it is added: give up after 5 s instead of queueing every sign-in behind the wait.
SET lock_timeout = '5s';

CREATE TABLE "push_sends" (
    "user_id" TEXT NOT NULL,
    "tag" VARCHAR(255) NOT NULL,
    "queued_at" TIMESTAMP(3) NOT NULL,
    "attempted_at" TIMESTAMP(3),
    "sent_at" TIMESTAMP(3),
    "notice_id" UUID,
    "actor_id" TEXT,
    "room_id" TEXT,
    "device_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "accepted_by" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "claim" UUID,
    "due_at" TIMESTAMP(3),

    CONSTRAINT "push_sends_pkey" PRIMARY KEY ("user_id","tag")
);

CREATE INDEX "push_sends_due_at_idx" ON "push_sends"("due_at");

ALTER TABLE "push_sends" ADD CONSTRAINT "push_sends_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

RESET lock_timeout;

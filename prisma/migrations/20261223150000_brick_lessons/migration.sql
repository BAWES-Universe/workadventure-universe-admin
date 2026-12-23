-- Brick schools (approved item 43). A Brick starts at "ask": it takes no lesson until its owner says yes.
SET lock_timeout = '5s';

ALTER TABLE "bots" ADD COLUMN "lessons_by" VARCHAR(8) NOT NULL DEFAULT 'ask';

CREATE TABLE "brick_lessons" (
    "bot_id" TEXT NOT NULL,
    "lesson_id" VARCHAR(40) NOT NULL,
    "status" VARCHAR(12) NOT NULL,
    "before" INTEGER,
    "after" INTEGER,
    "results" JSONB NOT NULL DEFAULT '[]',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "claimed_until" TIMESTAMP(3),
    "told_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "brick_lessons_pkey" PRIMARY KEY ("bot_id", "lesson_id")
);

CREATE INDEX "brick_lessons_status_claimed_until_idx" ON "brick_lessons"("status", "claimed_until");

ALTER TABLE "brick_lessons" ADD CONSTRAINT "brick_lessons_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

RESET lock_timeout;

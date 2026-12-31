-- Skills (approved redraw of item 21, 25 Dec): the steps a Brick follows for one kind of job, in the SKILL.md format.
SET lock_timeout = '5s';

CREATE TABLE "brick_skills" (
    "id" TEXT NOT NULL,
    "bot_id" TEXT NOT NULL,
    "name" VARCHAR(64) NOT NULL,
    "title" VARCHAR(80) NOT NULL,
    "description" VARCHAR(1024) NOT NULL,
    "source" VARCHAR(8) NOT NULL,
    "origin" VARCHAR(300),
    "files" JSONB NOT NULL DEFAULT '[]',
    "programs" INTEGER NOT NULL DEFAULT 0,
    "status" VARCHAR(8) NOT NULL,
    "is_on" BOOLEAN NOT NULL DEFAULT true,
    "reason" VARCHAR(300),
    "lease" VARCHAR(36),
    "claimed_until" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "brick_skills_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "brick_skills_bot_id_status_idx" ON "brick_skills"("bot_id", "status");

CREATE INDEX "brick_skills_status_claimed_until_idx" ON "brick_skills"("status", "claimed_until");

ALTER TABLE "brick_skills" ADD CONSTRAINT "brick_skills_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Whether a skill was ever written onto the Brick's machine: a metadata-only column
ALTER TABLE "brick_computers" ADD COLUMN "skills_on_computer" BOOLEAN NOT NULL DEFAULT false;

RESET lock_timeout;

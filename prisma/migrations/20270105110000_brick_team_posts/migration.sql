-- CreateTable
CREATE TABLE "brick_team_apps" (
    "id" TEXT NOT NULL,
    "bot_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "account" TEXT NOT NULL DEFAULT '',
    "signer_id" TEXT,
    "generation" INTEGER NOT NULL DEFAULT 0,
    "post" TEXT NOT NULL DEFAULT 'asksFirst',

    CONSTRAINT "brick_team_apps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "brick_team_posts" (
    "id" TEXT NOT NULL,
    "bot_id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "request_id" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "text" TEXT NOT NULL,
    "room_id" TEXT,
    "image_event_id" TEXT,
    "scheduled_at" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'pending',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "author_id" TEXT,
    "planner_id" TEXT,
    "approver_id" TEXT,
    "approved_at" TIMESTAMP(3),
    "automatic" BOOLEAN NOT NULL DEFAULT false,
    "claimed_at" TIMESTAMP(3),
    "sent_at" TIMESTAMP(3),

    CONSTRAINT "brick_team_posts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "brick_team_apps_bot_id_key_key" ON "brick_team_apps"("bot_id", "key");

-- CreateIndex
CREATE UNIQUE INDEX "brick_team_apps_bot_id_id_key" ON "brick_team_apps"("bot_id", "id");

-- CreateIndex
CREATE INDEX "brick_team_posts_bot_id_created_at_idx" ON "brick_team_posts"("bot_id", "created_at");

-- CreateIndex
CREATE INDEX "brick_team_posts_status_scheduled_at_idx" ON "brick_team_posts"("status", "scheduled_at");

-- CreateIndex
CREATE UNIQUE INDEX "brick_team_posts_bot_id_author_id_request_id_key" ON "brick_team_posts"("bot_id", "author_id", "request_id");

-- AddForeignKey
ALTER TABLE "brick_team_apps" ADD CONSTRAINT "brick_team_apps_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_team_apps" ADD CONSTRAINT "brick_team_apps_signer_id_fkey" FOREIGN KEY ("signer_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_team_posts" ADD CONSTRAINT "brick_team_posts_bot_id_app_id_fkey" FOREIGN KEY ("bot_id", "app_id") REFERENCES "brick_team_apps"("bot_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_team_posts" ADD CONSTRAINT "brick_team_posts_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_team_posts" ADD CONSTRAINT "brick_team_posts_planner_id_fkey" FOREIGN KEY ("planner_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_team_posts" ADD CONSTRAINT "brick_team_posts_approver_id_fkey" FOREIGN KEY ("approver_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A post always addresses a team destination on this same Brick.
ALTER TABLE brick_team_apps
  ADD CHECK (post IN ('asksFirst', 'off', 'rightAway')),
  ADD CHECK (generation >= 0);
ALTER TABLE brick_team_posts
  ADD CHECK (status IN ('pending', 'approved', 'paused', 'stopped', 'sending', 'sent', 'failed')),
  ADD CHECK (revision > 0 AND generation >= 0),
  ADD CHECK (char_length(text) BETWEEN 1 AND 4000),
  ADD CHECK (image_event_id IS NULL OR room_id IS NOT NULL),
  ADD CHECK (status NOT IN ('approved', 'sending', 'sent') OR approved_at IS NOT NULL),
  ADD CHECK (status NOT IN ('sending', 'sent') OR claimed_at IS NOT NULL),
  ADD CHECK ((status = 'sent') = (sent_at IS NOT NULL));

-- The Brick's good news about a maker's own work (31 Dec 2026). Adds only: one new table.
-- A row is one piece of news about one page or template, said once. told_at is NULL until the bot server says it went out.
CREATE TABLE "discover_news" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "subject_id" TEXT NOT NULL,
    "news" VARCHAR(20) NOT NULL,
    "claimed_at" TIMESTAMP(3) NOT NULL,
    "told_at" TIMESTAMP(3),
    CONSTRAINT "discover_news_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "discover_news_kind_subject_id_news_key" ON "discover_news"("kind", "subject_id", "news");
CREATE INDEX "discover_news_user_id_claimed_at_idx" ON "discover_news"("user_id", "claimed_at");

SET lock_timeout = '5s';
ALTER TABLE "discover_news" ADD CONSTRAINT "discover_news_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
RESET lock_timeout;

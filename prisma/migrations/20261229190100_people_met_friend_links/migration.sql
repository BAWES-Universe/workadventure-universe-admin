-- People you've met (one row per pair: the room of their latest bubble and when) and friend links.
-- Both tables are new, so no lock is taken on anything that is read today beyond the foreign keys.
SET lock_timeout = '5s';

CREATE TABLE "people_met" (
    "user1_id" TEXT NOT NULL,
    "user2_id" TEXT NOT NULL,
    "play_uri" TEXT NOT NULL,
    "met_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "people_met_pkey" PRIMARY KEY ("user1_id", "user2_id")
);

CREATE INDEX "people_met_user2_id_idx" ON "people_met"("user2_id");
CREATE INDEX "people_met_met_at_idx" ON "people_met"("met_at");

CREATE TABLE "friend_links" (
    "user_id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "friend_links_pkey" PRIMARY KEY ("user_id")
);

CREATE UNIQUE INDEX "friend_links_code_key" ON "friend_links"("code");

ALTER TABLE "people_met" ADD CONSTRAINT "people_met_user1_id_fkey" FOREIGN KEY ("user1_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "people_met" ADD CONSTRAINT "people_met_user2_id_fkey" FOREIGN KEY ("user2_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "friend_links" ADD CONSTRAINT "friend_links_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

RESET lock_timeout;

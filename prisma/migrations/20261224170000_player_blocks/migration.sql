-- Both kinds of Block stop friend requests. Two new tables; nothing existing changes.
CREATE TABLE "player_blocks" (
    "blocker_id" TEXT NOT NULL,
    "blocked_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'requests',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "player_blocks_pkey" PRIMARY KEY ("blocker_id","blocked_id","kind")
);
CREATE INDEX "player_blocks_blocked_id_idx" ON "player_blocks"("blocked_id");

CREATE TABLE "held_friend_requests" (
    "from_id" TEXT NOT NULL,
    "to_id" TEXT NOT NULL,
    "reason" VARCHAR(300),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "held_friend_requests_pkey" PRIMARY KEY ("from_id","to_id")
);
CREATE INDEX "held_friend_requests_to_id_idx" ON "held_friend_requests"("to_id");

ALTER TABLE "player_blocks" ADD CONSTRAINT "player_blocks_blocker_id_fkey" FOREIGN KEY ("blocker_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "player_blocks" ADD CONSTRAINT "player_blocks_blocked_id_fkey" FOREIGN KEY ("blocked_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "held_friend_requests" ADD CONSTRAINT "held_friend_requests_from_id_fkey" FOREIGN KEY ("from_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "held_friend_requests" ADD CONSTRAINT "held_friend_requests_to_id_fkey" FOREIGN KEY ("to_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

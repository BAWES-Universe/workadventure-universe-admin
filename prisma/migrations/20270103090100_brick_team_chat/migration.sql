-- The one team chat of a shared Brick (lib/brick-team-room.ts): the room the game's bot server made. A new, empty table.
SET lock_timeout = '5s';

CREATE TABLE "brick_team_chats" (
    "bot_id" TEXT NOT NULL,
    "room_id" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "brick_team_chats_pkey" PRIMARY KEY ("bot_id")
);

CREATE UNIQUE INDEX "brick_team_chats_room_id_key" ON "brick_team_chats"("room_id");

ALTER TABLE "brick_team_chats" ADD CONSTRAINT "brick_team_chats_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

RESET lock_timeout;

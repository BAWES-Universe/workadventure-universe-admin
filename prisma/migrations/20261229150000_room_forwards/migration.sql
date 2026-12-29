-- Addresses that rooms have left, so their old links still lead to them. A new, empty table; no existing row changes.
-- The foreign key takes a brief lock on rooms.
SET lock_timeout = '5s';

CREATE TABLE "room_forwards" (
    "universe_slug" TEXT NOT NULL,
    "world_slug" TEXT NOT NULL,
    "room_slug" TEXT NOT NULL,
    "room_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "room_forwards_pkey" PRIMARY KEY ("universe_slug", "world_slug", "room_slug")
);

CREATE INDEX "room_forwards_room_id_idx" ON "room_forwards"("room_id");

ALTER TABLE "room_forwards" ADD CONSTRAINT "room_forwards_room_id_fkey"
    FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

RESET lock_timeout;

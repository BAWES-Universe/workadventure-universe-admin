-- House rules (Ring and Friends, part 4): a universe, a world or a room can make things quieter for everyone inside it.
-- Null means the place sets no rule of its own. The shape is read and written by lib/house-rules.ts.
ALTER TABLE "universes" ADD COLUMN "house_rules" JSONB;
ALTER TABLE "worlds" ADD COLUMN "house_rules" JSONB;
ALTER TABLE "rooms" ADD COLUMN "house_rules" JSONB;

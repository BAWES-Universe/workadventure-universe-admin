-- Public stars and people who opened it (31 Dec 2026). Adds only: a rollback keeps every star.
-- counted_at: when a star became one everyone's count includes. NULL is a private save, which is every star made before this
-- (the Starred page promised "Only you see your stars.") and every one an older game or Orbit makes.
-- public_open: true for an opening that may count its person: of a page on Discover at that moment, not opened from a chat.
-- NULL on every earlier row, whose chat was not recorded.
SET lock_timeout = '5s';

ALTER TABLE "artifact_stars" ADD COLUMN "counted_at" TIMESTAMP(3);
ALTER TABLE "brick_template_stars" ADD COLUMN "counted_at" TIMESTAMP(3);
ALTER TABLE "artifact_facts" ADD COLUMN "public_open" BOOLEAN;

RESET lock_timeout;

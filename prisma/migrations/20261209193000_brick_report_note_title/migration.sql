-- The title a Brick report note's receipt showed when it was kept (fixed words only, never chat words): the same note sent again answers
-- with it, so an App renamed or removed since, or a later note retitling the shared problem, never changes the first receipt.
-- Empty on notes kept before; those keep answering as they did.
ALTER TABLE "brick_report_notes" ADD COLUMN "title" VARCHAR(80);

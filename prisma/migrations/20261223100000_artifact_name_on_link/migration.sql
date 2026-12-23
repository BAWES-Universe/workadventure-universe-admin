-- Who a shared page credits: its maker's name, with the Brick's, on the page the link opens and on its link preview.
-- The owner can turn it off in Share. Links that were already public when this shipped keep showing no name until their
-- owner turns it on. Every statement is bounded.
SET lock_timeout = '5s';

ALTER TABLE "artifacts" ADD COLUMN "name_on_link" BOOLEAN NOT NULL DEFAULT true;
UPDATE "artifacts" SET "name_on_link" = false WHERE "open_scope" IN ('link', 'public');

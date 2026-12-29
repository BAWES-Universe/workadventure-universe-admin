-- The owner's own "Open browser" on a Brick's computer: when they last used it (for the idle close), whose own sign-ins are kept on the machine, and when they were last thrown away.
-- And whether its browser was asked to show a phone page, which a return to Brick must switch off.
ALTER TABLE "computer_jobs" ADD COLUMN "browser_used_at" TIMESTAMP(3);
ALTER TABLE "brick_computers" ADD COLUMN "signins_kept_for" TEXT;
ALTER TABLE "brick_computers" ADD COLUMN "signins_forgotten_at" TIMESTAMP(3);
ALTER TABLE "brick_computers" ADD COLUMN "signins_delete_due" VARCHAR(8);
ALTER TABLE "brick_computers" ADD COLUMN "phone_page_on" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "brick_computers" ADD COLUMN "phone_page_seq" INTEGER NOT NULL DEFAULT 0;

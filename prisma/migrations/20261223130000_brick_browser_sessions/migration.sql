-- The owner's own "Open browser" on a Brick's computer: when they last used it (for the idle close), and whose own sign-ins are kept on the machine.
ALTER TABLE "computer_jobs" ADD COLUMN "browser_used_at" TIMESTAMP(3);
ALTER TABLE "brick_computers" ADD COLUMN "signins_kept_for" TEXT;

-- A removal asked for by deleting a room bot waits while a list of what was shared nearby names the file
ALTER TABLE "bot_file_removals" ADD COLUMN "waits_for_lists" BOOLEAN NOT NULL DEFAULT false;

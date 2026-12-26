-- The chat file's short id (f12) a job's copy was made from: a file removed from the chat since has no record left to match it by
ALTER TABLE "computer_job_inputs" ADD COLUMN "file_number" INTEGER;
-- The copies made before this: taken from the file rows that are still there
UPDATE "computer_job_inputs" AS i SET "file_number" = f."number" FROM "bot_files" AS f WHERE f."id" = i."bot_file_id" AND i."file_number" IS NULL;

-- The copies made before the short file id was kept are filled in from the file rows that are still there. The migration before this one was first released to its branch without the fill: a database that ran that version gets it here.
-- Safe to run again: only empty ids are written.
UPDATE "computer_job_inputs" AS i SET "file_number" = f."number" FROM "bot_files" AS f WHERE f."id" = i."bot_file_id" AND i."file_number" IS NULL;

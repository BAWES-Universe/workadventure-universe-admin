-- The chat file the person said yes to copy onto the Brick's computer for one job (file reading, step 5). No foreign key to bot_files on purpose:
-- a file the person removes later must leave the job's own row, so the job finds it gone instead of losing the row.
CREATE TABLE "computer_job_inputs" (
    "id" TEXT NOT NULL,
    "job_id" TEXT NOT NULL,
    "bot_file_id" TEXT NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "bytes" INTEGER NOT NULL,
    "state" VARCHAR(10) NOT NULL DEFAULT 'pending',
    "fail_why" VARCHAR(20),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "copying_at" TIMESTAMP(3),
    "copied_at" TIMESTAMP(3),

    CONSTRAINT "computer_job_inputs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "computer_job_inputs_job_id_bot_file_id_key" ON "computer_job_inputs"("job_id", "bot_file_id");
CREATE INDEX "computer_job_inputs_job_id_idx" ON "computer_job_inputs"("job_id");

ALTER TABLE "computer_job_inputs" ADD CONSTRAINT "computer_job_inputs_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "computer_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

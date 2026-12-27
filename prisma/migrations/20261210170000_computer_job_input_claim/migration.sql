-- One copy of a chat file at a time (file reading, step 5): the moment a copy was claimed, and the claim's own id, so only the request that holds the claim settles the row.
-- Its own migration: the table's first migration was already applied on dev without them. IF NOT EXISTS because an earlier head of that migration did carry `copying_at`, so a
-- database that applied that one reaches the same schema. Both columns are nullable, nothing is rewritten.
ALTER TABLE "computer_job_inputs" ADD COLUMN IF NOT EXISTS "copying_at" TIMESTAMP(3);
ALTER TABLE "computer_job_inputs" ADD COLUMN IF NOT EXISTS "claim_id" VARCHAR(40);

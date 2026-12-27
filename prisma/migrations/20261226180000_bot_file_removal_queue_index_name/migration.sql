-- One removal per sender of a copy keeps the earlier index's name. Another change creates that table and an index of that
-- name on (bucket, file_id) alone, only if the name is free: whichever runs first, the rule that stays is this one.
-- "IF to_regclass": there is nothing to do where the name is already on the three columns
DO $$
BEGIN
  IF to_regclass('bot_file_removal_queue_bucket_file_id_held_for_key') IS NOT NULL THEN
    DROP INDEX IF EXISTS "bot_file_removal_queue_bucket_file_id_key";
    ALTER INDEX "bot_file_removal_queue_bucket_file_id_held_for_key" RENAME TO "bot_file_removal_queue_bucket_file_id_key";
  END IF;
END $$;

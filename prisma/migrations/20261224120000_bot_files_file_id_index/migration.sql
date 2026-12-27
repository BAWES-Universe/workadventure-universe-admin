-- The list of stored files to take out of the uploader holds one back while a bot's file row still names it, found by file id.
--
-- Built CONCURRENTLY so saving a file is never blocked while it builds, and therefore the ONLY statement of this migration.
CREATE INDEX CONCURRENTLY "bot_files_file_id_idx" ON "bot_files"("file_id");

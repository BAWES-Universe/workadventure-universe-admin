-- Until when a list of what was shared nearby can hold a queued removal back. Empty, as every row has it: for as long as a list
-- names the file. Set only for the files of a deleted room bot (lib/brick-files.ts). One empty column; no row changes
SET lock_timeout = '5s';
ALTER TABLE "bot_file_removal_queue" ADD COLUMN "lists_hold_until" TIMESTAMP(3);
RESET lock_timeout;

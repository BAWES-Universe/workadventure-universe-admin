-- One time, approved by the owner on 23 December (issue #512): deleting a bot used to leave these rows behind. Nothing links them to the bot, so no
-- screen shows them. Only rows whose bot has no row at all are removed: a bot that stands, and a deleted Brick that still has its Undo, keep theirs.
-- It cannot be undone.
DELETE FROM "bots_memory" AS r WHERE NOT EXISTS (SELECT 1 FROM "bots" AS b WHERE b."id" = r."bot_id");
DELETE FROM "bots_conversations_recent" AS r WHERE NOT EXISTS (SELECT 1 FROM "bots" AS b WHERE b."id" = r."bot_id");
DELETE FROM "bot_memory_forgets" AS r WHERE NOT EXISTS (SELECT 1 FROM "bots" AS b WHERE b."id" = r."bot_id");
DELETE FROM "bot_memory_forgets_done" AS r WHERE NOT EXISTS (SELECT 1 FROM "bots" AS b WHERE b."id" = r."bot_id");
DELETE FROM "bot_memory_item_forgets" AS r WHERE NOT EXISTS (SELECT 1 FROM "bots" AS b WHERE b."id" = r."bot_id");
DELETE FROM "bots_metrics" AS r WHERE NOT EXISTS (SELECT 1 FROM "bots" AS b WHERE b."id" = r."bot_id");
-- A test result that names no bot is not a deleted bot's: it stays
DELETE FROM "bots_test_results" AS r WHERE r."bot_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "bots" AS b WHERE b."id" = r."bot_id");

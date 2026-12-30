-- What a tool does, apart from its wording: a second fingerprint of its inputs' names, types and choices, its labels and its server's
-- address, and the inputs' names. Null until the tool is next read with its old fingerprint unchanged. No existing row changes.
ALTER TABLE "bot_mcp_tools" ADD COLUMN "does_fingerprint" VARCHAR(128);
ALTER TABLE "bot_mcp_tools" ADD COLUMN "input_names" TEXT[] NOT NULL DEFAULT '{}';
-- Visitors lost this action when it changed and nobody has been shown the card about it yet: the heading it had, what is different,
-- and who had opened it. Null otherwise.
ALTER TABLE "bot_mcp_tools" ADD COLUMN "reopen_heading" VARCHAR(20);
ALTER TABLE "bot_mcp_tools" ADD COLUMN "reopen_note" VARCHAR(300);
ALTER TABLE "bot_mcp_tools" ADD COLUMN "reopen_by_id" TEXT;

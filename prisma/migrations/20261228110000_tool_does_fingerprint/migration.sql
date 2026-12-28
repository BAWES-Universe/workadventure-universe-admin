-- What a tool does, apart from its wording: a second fingerprint of its inputs' names, types and choices, its labels and its server's
-- address, and the inputs' names. Null until the tool is next read with its old fingerprint unchanged. No existing row changes.
ALTER TABLE "bot_mcp_tools" ADD COLUMN "does_fingerprint" VARCHAR(128);
ALTER TABLE "bot_mcp_tools" ADD COLUMN "input_names" TEXT[] NOT NULL DEFAULT '{}';

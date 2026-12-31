-- The Brick's newer description of a creation whose owner wrote or cleared theirs (game #2536). It is kept beside theirs and
-- offered in Share once; nothing reads it as the description. Both columns are new, so a server from before them keeps working.
SET lock_timeout = '5s';
ALTER TABLE artifact_versions ADD COLUMN line_suggestion TEXT, ADD COLUMN line_suggestion_seen BOOLEAN NOT NULL DEFAULT false;
RESET lock_timeout;

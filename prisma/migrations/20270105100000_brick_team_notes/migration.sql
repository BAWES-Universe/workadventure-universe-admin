-- Shared words survive a person leaving. Removing the Brick itself removes them.
CREATE TABLE brick_team_notes (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE ON UPDATE CASCADE,
    text TEXT NOT NULL CHECK (char_length(text) BETWEEN 1 AND 4000 AND btrim(text) <> ''),
    author_id TEXT REFERENCES users(id) ON DELETE SET NULL ON UPDATE CASCADE,
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    saver_id TEXT REFERENCES users(id) ON DELETE SET NULL ON UPDATE CASCADE,
    saved_at TIMESTAMP(3),
    CHECK (saver_id IS NULL OR saved_at IS NOT NULL)
);
CREATE INDEX brick_team_notes_bot_id_saved_at_idx ON brick_team_notes(bot_id, saved_at);

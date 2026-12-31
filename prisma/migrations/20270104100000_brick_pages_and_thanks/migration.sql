-- Additive. No changes to publishing, skills, or the existing people profile.
CREATE TABLE brick_page_settings (
  bot_id text PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
  visibility text NOT NULL DEFAULT 'visible' CHECK (visibility IN ('visible','friends','onlyMe')),
  hidden_skills text[] NOT NULL DEFAULT '{}'
);

-- The service attests one completed DM artifact or a successfully installed lesson.
-- No excerpts, names, pictures, skill text, file addresses or draft titles are stored.
CREATE TABLE brick_help (
  id text PRIMARY KEY,
  bot_id text NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  giver_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  learner_id text REFERENCES bots(id) ON DELETE CASCADE,
  artifact_id text UNIQUE REFERENCES artifacts(id) ON DELETE CASCADE,
  kind text NOT NULL,
  topic text,
  -- A taught skill's short name, checked before it may show. Null reads as "a new skill".
  title text,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  thanked_at timestamp(3),
  revoked_at timestamp(3),
  hidden boolean NOT NULL DEFAULT false,
  CONSTRAINT brick_help_source CHECK (
    (kind = 'skill' AND learner_id IS NOT NULL AND learner_id <> bot_id AND artifact_id IS NULL
      AND topic IS NOT NULL AND topic IN ('price-menu','invoice-check','shop-sign','event-plan','stock-check','custom'))
    OR
    (kind IN ('app','page','svg','markdown') AND learner_id IS NULL AND artifact_id IS NOT NULL AND topic IS NULL)
  )
);
CREATE INDEX brick_help_bot_id_thanked_at_idx ON brick_help(bot_id, thanked_at);
CREATE INDEX brick_help_giver_id_created_at_idx ON brick_help(giver_id, created_at);
CREATE INDEX brick_help_learner_id_idx ON brick_help(learner_id);

-- What a runner's committed failure rests on, kept with the intent so the ending is judged the same however it is completed (its finish, a replacement's, or the sweep).
-- Only `browser_shared` is kept (the pool basis is checked when the intent is made and never stored). Nullable, no default: adding it rewrites nothing.
ALTER TABLE "computer_finish_intents" ADD COLUMN IF NOT EXISTS "basis" VARCHAR(16);

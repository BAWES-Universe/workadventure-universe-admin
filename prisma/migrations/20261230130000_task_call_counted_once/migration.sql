-- A goal or task call this Orbit takes carries a report key that starts with "t-". An Orbit from before it writes the same call
-- under a random key, so a report sent to both, while they run side by side or after a fall back, would count a second reply.
-- The database refuses that second row: a report sent again carries the same time and figures.
CREATE FUNCTION "bots_ai_usage_task_call_once"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "bots_ai_usage" a WHERE a."brick_run_id" = NEW."brick_run_id" AND a."bot_id" = NEW."bot_id"
      AND a."channel" = 'task' AND left(a."report_key", 2) = 't-' AND a."timestamp" = NEW."timestamp"
      AND a."tokens_used" = NEW."tokens_used" AND a."latency" IS NOT DISTINCT FROM NEW."latency"
      AND a."input_tokens" IS NOT DISTINCT FROM NEW."input_tokens" AND a."output_tokens" IS NOT DISTINCT FROM NEW."output_tokens"
      AND a."cost_micros" IS NOT DISTINCT FROM NEW."cost_micros") THEN
    RAISE EXCEPTION 'This goal or task call is already counted';
  END IF;
  RETURN NEW;
END $$;

SET lock_timeout = '5s';
CREATE TRIGGER "bots_ai_usage_task_call_once" BEFORE INSERT ON "bots_ai_usage"
  FOR EACH ROW WHEN (NEW."channel" = 'task' AND NEW."brick_run_id" IS NOT NULL
    AND left(NEW."report_key", 2) <> 't-' AND left(NEW."report_key", 1) <> 'w')
  EXECUTE FUNCTION "bots_ai_usage_task_call_once"();
RESET lock_timeout;

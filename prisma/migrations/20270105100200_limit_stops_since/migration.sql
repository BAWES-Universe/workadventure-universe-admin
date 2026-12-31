-- From when this Universe keeps the uses a limit turned away (lib/limit-stops.ts). The Limits page says how many people ran out in a
-- month only when the whole of that month is on record; a month from before this has no count. Kept once: running it again changes nothing.
INSERT INTO "app_settings" ("key", "value", "updated_at")
VALUES ('limitStopsSince', to_jsonb(to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')), CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

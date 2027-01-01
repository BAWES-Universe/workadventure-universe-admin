-- An older Orbit can still change friendships, block a person, and delete an account. Revoke in
-- those same transactions, across every writer, so lifting a block never brings back a grant.
BEGIN;

CREATE TABLE "friend_call_grants" (
    "recipient_id" TEXT NOT NULL,
    "caller_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "friend_call_grants_pkey" PRIMARY KEY ("recipient_id", "caller_id"),
    CONSTRAINT "friend_call_grants_other_person" CHECK ("recipient_id" <> "caller_id"),
    CONSTRAINT "friend_call_grants_recipient_id_fkey" FOREIGN KEY ("recipient_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "friend_call_grants_caller_id_fkey" FOREIGN KEY ("caller_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "friend_call_grants_caller_id_idx" ON "friend_call_grants"("caller_id");

CREATE FUNCTION revoke_friend_call_grants() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    first_id TEXT;
    second_id TEXT;
BEGIN
    IF TG_TABLE_NAME = 'friendships' THEN
        first_id := NEW.user1_id;
        second_id := NEW.user2_id;
    ELSE
        first_id := NEW.blocker_id;
        second_id := NEW.blocked_id;
    END IF;
    DELETE FROM "friend_call_grants"
    WHERE (recipient_id = first_id AND caller_id = second_id)
       OR (recipient_id = second_id AND caller_id = first_id);
    RETURN NULL;
END;
$$;

CREATE TRIGGER friendship_block_revokes_calls
    AFTER INSERT OR UPDATE OF "status" ON "friendships"
    FOR EACH ROW WHEN (NEW.status = 'blocked') EXECUTE FUNCTION revoke_friend_call_grants();

CREATE TRIGGER player_block_revokes_calls
    AFTER INSERT OR UPDATE ON "player_blocks"
    FOR EACH ROW EXECUTE FUNCTION revoke_friend_call_grants();

-- Take this snapshot once. A later change to Invite in either direction cannot change Call.
INSERT INTO "user_preferences" ("id", "user_id", "key", "value", "updated_at")
SELECT gen_random_uuid()::text, "user_id", 'people.callFrom', '"nobody"'::jsonb, CURRENT_TIMESTAMP
FROM "user_preferences" WHERE "key" = 'people.ringFrom' AND "value" = '"nobody"'::jsonb
ON CONFLICT ("user_id", "key") DO NOTHING;

COMMIT;

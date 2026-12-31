-- The Budget page: readings of what paid services have left, the warnings and their chat messages, and the list of limit changes.

CREATE TABLE "budget_readings" (
    "id" TEXT NOT NULL,
    "source" VARCHAR(20) NOT NULL,
    "account" VARCHAR(20) NOT NULL,
    "read_at" TIMESTAMP(3) NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "unit" VARCHAR(12),
    "remaining" BIGINT,
    "capacity" BIGINT,
    "renews_at" TIMESTAMP(3),
    "refills" BOOLEAN NOT NULL DEFAULT false,
    "blocked" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "budget_readings_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "budget_readings_source_account_read_at_idx" ON "budget_readings"("source", "account", "read_at");

CREATE TABLE "budget_warnings" (
    "id" TEXT NOT NULL,
    "item" VARCHAR(40) NOT NULL,
    "opened_at" TIMESTAMP(3) NOT NULL,
    "urgent_at" TIMESTAMP(3),
    "closed_at" TIMESTAMP(3),
    "facts" JSONB NOT NULL,
    CONSTRAINT "budget_warnings_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "budget_warnings_closed_at_idx" ON "budget_warnings"("closed_at");
CREATE UNIQUE INDEX "budget_warnings_one_open" ON "budget_warnings"("item") WHERE "closed_at" IS NULL;

CREATE TABLE "budget_warning_messages" (
    "key" VARCHAR(80) NOT NULL,
    "warning_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "level" VARCHAR(10) NOT NULL,
    "lease" VARCHAR(40),
    "leased_at" TIMESTAMP(3),
    "sent_at" TIMESTAMP(3),
    CONSTRAINT "budget_warning_messages_pkey" PRIMARY KEY ("key")
);

CREATE TABLE "budget_changes" (
    "id" TEXT NOT NULL DEFAULT (gen_random_uuid())::text,
    "setting_key" VARCHAR(100) NOT NULL,
    "old_value" JSONB,
    "new_value" JSONB NOT NULL,
    "changed_by_id" TEXT,
    "changed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "budget_changes_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "budget_changes_changed_at_idx" ON "budget_changes"("changed_at");

-- When to warn: 7 days before something runs out, urgent at 2. A super admin edits both on the Budget page. Written before the
-- trigger below, so the list of changes does not start with a change nobody made.
INSERT INTO "app_settings" ("key", "value", "updated_at")
VALUES ('budget-warnings', '{"warnDays": 7, "urgentDays": 2}'::jsonb, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

-- Every saved change to a limit is written down, whichever code saved it.
CREATE FUNCTION "budget_note_change"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    before jsonb := NULL;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW."value" IS NOT DISTINCT FROM OLD."value" THEN
            RETURN NULL;
        END IF;
        before := OLD."value";
    END IF;
    INSERT INTO "budget_changes" ("setting_key", "old_value", "new_value", "changed_by_id", "changed_at")
    VALUES (NEW."key", before, NEW."value", NEW."updated_by_id", (now() AT TIME ZONE 'UTC'));
    RETURN NULL;
END
$$;

CREATE TRIGGER "budget_note_change"
    AFTER INSERT OR UPDATE OF "value" ON "app_settings"
    FOR EACH ROW
    WHEN (NEW."key" IN ('meter', 'bot-limits', 'voice-limits', 'instant-limits', 'code-job-limits', 'budget-warnings'))
    EXECUTE FUNCTION "budget_note_change"();

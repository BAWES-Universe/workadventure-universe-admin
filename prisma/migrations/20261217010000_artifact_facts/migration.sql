-- New tables only. The lock budget (SET at the start, RESET at the end) is checked by
-- __tests__/migrations/artifact-facts.test.ts.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "artifact_facts" (
    "id" TEXT NOT NULL,
    "artifact_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "action" VARCHAR(20) NOT NULL,
    "user_id" TEXT,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "surface" VARCHAR(20),
    "viewer" VARCHAR(20),
    "verified_rendered_at" TIMESTAMP(3),
    "anonymous_rendered_at" TIMESTAMP(3),
    "from_scope" VARCHAR(20),
    "to_scope" VARCHAR(20),
    "from_change" VARCHAR(20),
    "to_change" VARCHAR(20),
    "by_owner" BOOLEAN,
    "source_id" TEXT,
    "source_version" INTEGER,

    CONSTRAINT "artifact_facts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "artifact_facts_action" CHECK ("action" IN ('open', 'share', 'publish', 'unpublish', 'copy')),
    CONSTRAINT "artifact_facts_version" CHECK ("version" > 0 AND ("source_version" IS NULL OR "source_version" > 0)),
    CONSTRAINT "artifact_facts_open" CHECK (
        CASE WHEN "action" = 'open' THEN
            "surface" IS NOT NULL AND "surface" IN ('game', 'public')
            AND "viewer" IS NOT NULL AND "viewer" IN ('owner', 'person', 'guest', 'brick')
            AND ("viewer" NOT IN ('guest', 'brick') OR "user_id" IS NULL)
        ELSE "surface" IS NULL AND "viewer" IS NULL END
    ),
    CONSTRAINT "artifact_facts_verified" CHECK (
        "verified_rendered_at" IS NULL OR ("action" = 'open' AND "viewer" = 'person' AND "user_id" IS NOT NULL)
    ),
    CONSTRAINT "artifact_facts_anonymous" CHECK (
        "anonymous_rendered_at" IS NULL OR ("action" = 'open' AND "viewer" = 'guest' AND "user_id" IS NULL)
    )
);

-- CreateTable
CREATE TABLE "artifact_renders" (
    "artifact_id" TEXT NOT NULL,
    "last_verified_non_owner_render_at" TIMESTAMP(3),

    CONSTRAINT "artifact_renders_pkey" PRIMARY KEY ("artifact_id")
);

-- CreateIndex
CREATE INDEX "artifact_facts_artifact_id_version_occurred_at_idx" ON "artifact_facts"("artifact_id", "version", "occurred_at");

-- CreateIndex
CREATE INDEX "artifact_facts_verified_rendered_at_artifact_id_version_idx" ON "artifact_facts"("verified_rendered_at", "artifact_id", "version");

-- CreateIndex
CREATE INDEX "artifact_facts_source_id_source_version_occurred_at_idx" ON "artifact_facts"("source_id", "source_version", "occurred_at");

-- CreateIndex (the retention sweep reads by time; erasing a person reads by account)
CREATE INDEX "artifact_facts_occurred_at_idx" ON "artifact_facts"("occurred_at");

-- CreateIndex
CREATE INDEX "artifact_facts_user_id_idx" ON "artifact_facts"("user_id");

RESET lock_timeout;

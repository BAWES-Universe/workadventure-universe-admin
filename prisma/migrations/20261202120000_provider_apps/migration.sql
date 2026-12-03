-- Every App the provider lists, cached (never deleted from), the one-row sync claim, the asks for Apps that need a one-time setup, and the audit of those setups.
-- CreateTable
CREATE TABLE "provider_apps" (
    "key" VARCHAR(60) NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "name_key" VARCHAR(255) NOT NULL,
    "slug_key" VARCHAR(60) NOT NULL,
    "blurb" VARCHAR(300) NOT NULL DEFAULT '',
    "categories" TEXT[],
    "groups" TEXT[],
    "connect" VARCHAR(8) NOT NULL,
    "auth_schemes" TEXT[],
    "logo_url" VARCHAR(500),
    "actions_count" INTEGER NOT NULL DEFAULT 0,
    "provider_order" INTEGER NOT NULL,
    "duplicate_of" VARCHAR(60),
    "first_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "missing_since" TIMESTAMP(3),

    CONSTRAINT "provider_apps_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "provider_app_syncs" (
    "id" VARCHAR(10) NOT NULL DEFAULT 'main',
    "refreshed_at" TIMESTAMP(3),
    "claimed_until" TIMESTAMP(3),
    "retry_after" TIMESTAMP(3),
    "last_count" INTEGER NOT NULL DEFAULT 0,
    "held_back_count" INTEGER,
    "shrunk_since" TIMESTAMP(3),
    "shrunk_reads" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "provider_app_syncs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_setup_asks" (
    "id" TEXT NOT NULL,
    "app_key" VARCHAR(60) NOT NULL,
    "person_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ready_at" TIMESTAMP(3),
    "notified_at" TIMESTAMP(3),
    "claimed_at" TIMESTAMP(3),

    CONSTRAINT "app_setup_asks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_setup_audits" (
    "id" TEXT NOT NULL,
    "app_key" VARCHAR(60) NOT NULL,
    "user_id" TEXT NOT NULL,
    "action" VARCHAR(20) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_setup_audits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "provider_apps_name_key_idx" ON "provider_apps"("name_key");

-- CreateIndex
CREATE INDEX "provider_apps_slug_key_idx" ON "provider_apps"("slug_key");

-- CreateIndex
CREATE INDEX "provider_apps_provider_order_idx" ON "provider_apps"("provider_order");

-- CreateIndex
CREATE INDEX "app_setup_asks_person_id_idx" ON "app_setup_asks"("person_id");

-- CreateIndex
CREATE INDEX "app_setup_asks_app_key_idx" ON "app_setup_asks"("app_key");

-- CreateIndex
CREATE UNIQUE INDEX "app_setup_asks_app_key_person_id_key" ON "app_setup_asks"("app_key", "person_id");

-- CreateIndex
CREATE INDEX "app_setup_audits_app_key_created_at_idx" ON "app_setup_audits"("app_key", "created_at");

-- AddForeignKey
ALTER TABLE "app_setup_asks" ADD CONSTRAINT "app_setup_asks_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- The directory counts how many people connected each App.
CREATE INDEX "app_connections_provider_toolkit_idx" ON "app_connections"("provider_toolkit");

-- How a ready-made App was connected (none, signIn, key or setup): pricing and the monthly ceiling follow the connection, not the App's current kind.
ALTER TABLE "app_connections" ADD COLUMN "connect_kind" VARCHAR(10);

-- Connections made before this kind was kept: until now, every ready-made App was connected by signing in, and it was priced as the
-- universe's own setup only while a super admin's setup of that App stood (app_settings 'ready-made-apps', apps.<key>.authConfigId).
-- They are given that kind now, so a later change of the App (to a key, or to a setup) never moves an older connection's price or cap.
UPDATE "app_connections" c SET "connect_kind" = CASE
    WHEN NULLIF((SELECT s."value" -> 'apps' -> c."provider_toolkit" ->> 'authConfigId' FROM "app_settings" s WHERE s."key" = 'ready-made-apps'), '') IS NOT NULL THEN 'setup'
    ELSE 'signIn'
  END
WHERE c."source" = 'ready_made' AND c."provider_toolkit" IS NOT NULL AND c."connect_kind" IS NULL;

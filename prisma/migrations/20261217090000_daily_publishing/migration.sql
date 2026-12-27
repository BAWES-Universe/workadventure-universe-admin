SET lock_timeout = '5s';
-- CreateTable
CREATE TABLE "daily_publishers" (
    "user_id" TEXT NOT NULL,
    "time_zone" TEXT NOT NULL,

    CONSTRAINT "daily_publishers_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "daily_publications" (
    "user_id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "artifact_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "trigger" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "team_id" TEXT,
    "team_copy_id" TEXT,
    "team_copy_version" INTEGER,
    "succeeded_at" TIMESTAMPTZ(3) NOT NULL,
    "time_zone" TEXT NOT NULL,
    "local_date" VARCHAR(10) NOT NULL,
    "personal" BOOLEAN NOT NULL,
    "team" BOOLEAN NOT NULL,
    "day_earned" BOOLEAN NOT NULL,
    "team_day_earned" BOOLEAN NOT NULL,

    CONSTRAINT "daily_publications_pkey" PRIMARY KEY ("user_id","request_id")
);

-- CreateTable
CREATE TABLE "daily_learning_notes" (
    "user_id" TEXT NOT NULL,
    "local_date" VARCHAR(10) NOT NULL,
    "note" TEXT NOT NULL,

    CONSTRAINT "daily_learning_notes_pkey" PRIMARY KEY ("user_id","local_date")
);

-- CreateTable
CREATE TABLE "daily_profile_pins" (
    "user_id" TEXT NOT NULL,
    "artifact_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "why" TEXT NOT NULL,
    "published_at" TIMESTAMP(3),

    CONSTRAINT "daily_profile_pins_pkey" PRIMARY KEY ("user_id","artifact_id")
);

-- CreateIndex
CREATE INDEX "daily_publications_user_id_artifact_id_version_idx" ON "daily_publications"("user_id", "artifact_id", "version");

-- CreateIndex
CREATE INDEX "daily_publications_user_id_local_date_idx" ON "daily_publications"("user_id", "local_date");

-- CreateIndex
CREATE INDEX "daily_publications_team_id_local_date_user_id_idx" ON "daily_publications"("team_id", "local_date", "user_id");

-- AddForeignKey
ALTER TABLE "daily_publishers" ADD CONSTRAINT "daily_publishers_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "daily_publications" ADD CONSTRAINT "daily_publications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "daily_publishers"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "daily_learning_notes" ADD CONSTRAINT "daily_learning_notes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "daily_publishers"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "daily_profile_pins" ADD CONSTRAINT "daily_profile_pins_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "daily_publishers"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

RESET lock_timeout;

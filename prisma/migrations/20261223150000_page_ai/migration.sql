-- CreateTable
CREATE TABLE "page_ai_jobs" (
    "id" TEXT NOT NULL,
    "artifact_id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "instruction" VARCHAR(500) NOT NULL,
    "sends" JSONB NOT NULL,
    "returns" VARCHAR(80) NOT NULL,
    "asked_hash" VARCHAR(64) NOT NULL,
    "approved_hash" VARCHAR(64),
    "runs_on" VARCHAR(50),
    "uses_per_day" INTEGER,
    "uses_per_visitor" INTEGER,
    "stopped_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "page_ai_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "page_ai_uses" (
    "id" TEXT NOT NULL,
    "job_id" TEXT NOT NULL,
    "visitor_key" VARCHAR(80) NOT NULL,
    "day" DATE NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "page_ai_uses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "page_ai_jobs_artifact_id_key" ON "page_ai_jobs"("artifact_id");

-- CreateIndex
CREATE INDEX "page_ai_jobs_owner_id_idx" ON "page_ai_jobs"("owner_id");

-- CreateIndex
CREATE INDEX "page_ai_uses_job_id_day_visitor_key_idx" ON "page_ai_uses"("job_id", "day", "visitor_key");

-- AddForeignKey
ALTER TABLE "page_ai_jobs" ADD CONSTRAINT "page_ai_jobs_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_ai_jobs" ADD CONSTRAINT "page_ai_jobs_artifact_id_fkey" FOREIGN KEY ("artifact_id") REFERENCES "artifacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_ai_uses" ADD CONSTRAINT "page_ai_uses_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "page_ai_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;


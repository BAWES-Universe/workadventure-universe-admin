-- AlterTable
ALTER TABLE "app_connections" ADD COLUMN     "sign_in_origin" TEXT;

-- CreateTable
CREATE TABLE "disconnected_app_sign_ins" (
    "connection_id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "toolkit" VARCHAR(60) NOT NULL,
    "provider_account_id" VARCHAR(255) NOT NULL,
    "origin" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "disconnected_app_sign_ins_pkey" PRIMARY KEY ("connection_id")
);

-- CreateIndex
CREATE INDEX "disconnected_app_sign_ins_origin_next_attempt_idx" ON "disconnected_app_sign_ins"("origin", "next_attempt");

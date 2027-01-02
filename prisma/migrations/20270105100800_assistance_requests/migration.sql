-- AlterTable
ALTER TABLE "brick_tellings" ADD COLUMN     "bot_id" TEXT;

-- AlterTable
ALTER TABLE "meter_requests" ADD COLUMN     "chat_bot_id" TEXT,
ADD COLUMN     "time_zone" VARCHAR(64);

-- CreateTable
CREATE TABLE "assistance_requests" (
    "id" TEXT NOT NULL,
    "person_id" TEXT NOT NULL,
    "about" VARCHAR(10) NOT NULL,
    "ref" VARCHAR(255) NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "line" VARCHAR(200),
    "app" VARCHAR(60),
    "bot_id" TEXT,
    "time_zone" VARCHAR(64),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "waiting_since" TIMESTAMP(3),
    "answered_at" TIMESTAMP(3),
    "answered_by_id" TEXT,
    "reminded_at" TIMESTAMP(3),

    CONSTRAINT "assistance_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistance_messages" (
    "id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "from_team" BOOLEAN NOT NULL,
    "author_id" TEXT NOT NULL,
    "text" VARCHAR(1000) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "assistance_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "assistance_requests_waiting_since_idx" ON "assistance_requests"("waiting_since");

-- CreateIndex
CREATE INDEX "assistance_requests_answered_at_idx" ON "assistance_requests"("answered_at");

-- CreateIndex
CREATE UNIQUE INDEX "assistance_requests_person_id_about_ref_key" ON "assistance_requests"("person_id", "about", "ref");

-- CreateIndex
CREATE INDEX "assistance_messages_request_id_created_at_idx" ON "assistance_messages"("request_id", "created_at");

-- AddForeignKey
ALTER TABLE "assistance_requests" ADD CONSTRAINT "assistance_requests_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistance_messages" ADD CONSTRAINT "assistance_messages_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "assistance_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;


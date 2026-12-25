-- Two new tables that nothing else points at (their rows go with the account) and one empty-able column: an Orbit from before them never reads or writes them.
-- Who has met something that stopped by itself, so the Status page can say how many people it reaches (lib/stops/noticed.ts).
CREATE TABLE "stop_seen" (
    "stop_key" VARCHAR(20) NOT NULL,
    "person_id" TEXT NOT NULL,
    "last_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stop_seen_pkey" PRIMARY KEY ("stop_key","person_id")
);

-- What a person's own Brick is to tell them (lib/brick-tell.ts).
CREATE TABLE "brick_tellings" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "key" VARCHAR(200) NOT NULL,
    "text" VARCHAR(1000) NOT NULL,
    "card" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3),
    "said_at" TIMESTAMP(3),
    "failed_why" VARCHAR(20),

    CONSTRAINT "brick_tellings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "brick_tellings_user_id_key_key" ON "brick_tellings"("user_id", "key");
CREATE INDEX "brick_tellings_said_at_failed_why_created_at_idx" ON "brick_tellings"("said_at", "failed_why", "created_at");

ALTER TABLE "brick_tellings" ADD CONSTRAINT "brick_tellings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Who met a stop goes with their account.
ALTER TABLE "stop_seen" ADD CONSTRAINT "stop_seen_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The priced units a run was bounded at, so a held App is compared page for page (lib/instant/held.ts). Empty for older runs.
ALTER TABLE "instant_runs" ADD COLUMN "units" INTEGER;

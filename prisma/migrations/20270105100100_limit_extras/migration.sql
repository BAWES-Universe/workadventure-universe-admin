-- Extra a super admin gives one person on a limit that is a count, until a day: AI replies (more in each reply window), App uses
-- (more money in the month) or voice (more seconds in the month). It ends by itself. Money for computers and Instant Apps stays
-- a gift in the credit books. A new table that nothing points at: an Orbit from before it never reads or writes it, and gives
-- the person their usual limit.
-- The foreign key locks writers of users out while it is made: give up after 5 s rather than queue sign-ins behind a slow one
SET lock_timeout = '5s';

CREATE TABLE "limit_extras" (
    "grant_key" VARCHAR(255) NOT NULL,
    "person_id" TEXT NOT NULL,
    "what" VARCHAR(10) NOT NULL,
    "amount" BIGINT NOT NULL,
    "starts_at" TIMESTAMP(3) NOT NULL,
    "ends_at" TIMESTAMP(3) NOT NULL,
    "given_by_id" TEXT NOT NULL,
    -- "End it now": when, and by whom. The day it was to end stays in ends_at
    "ended_at" TIMESTAMP(3),
    "ended_by_id" TEXT,

    CONSTRAINT "limit_extras_pkey" PRIMARY KEY ("grant_key"),
    CONSTRAINT "limit_extras_amount_check" CHECK ("amount" > 0),
    CONSTRAINT "limit_extras_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "limit_extras_person_id_ends_at_idx" ON "limit_extras"("person_id", "ends_at");

RESET lock_timeout;

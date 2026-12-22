-- Where a person has moved an issue of the Issues page (New has no row)
CREATE TABLE "issue_cases" (
    "key" VARCHAR(160) NOT NULL,
    "state" VARCHAR(16) NOT NULL,
    "issue" VARCHAR(200),
    "state_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "issue_cases_pkey" PRIMARY KEY ("key")
);

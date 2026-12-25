-- A wait belongs to the person, even when several Bricks are scheduled.
-- Delivery attempts are leases. The ID of a retry never changes.
-- The foreign key to users needs a lock on that table. Wait at most 5 s for it, so no new write queues behind a long one.
-- If it times out nothing is applied: mark this migration rolled back (`prisma migrate resolve --rolled-back
-- 20261219143000_usage_waits`) and deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE usage_waits (
  id text PRIMARY KEY,
  person_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product text NOT NULL CHECK (product IN ('apps','instant','goals')),
  bot_id text NOT NULL,
  item_id text NOT NULL,
  kind text NOT NULL,
  zone text NOT NULL,
  started_at timestamptz NOT NULL,
  resumes_at timestamptz NOT NULL,
  ended_at timestamptz,
  ended_by text,
  occurrences jsonb NOT NULL DEFAULT '{}',
  -- What ran out is the limit everyone shares, not this person's own
  shared boolean NOT NULL DEFAULT false,
  -- What the refused App step would have added, and the limit that refused it
  need_micros bigint,
  limit_micros bigint,
  offered_at timestamptz,
  told_at timestamptz,
  back_offered_at timestamptz,
  back_told_at timestamptz
);
CREATE UNIQUE INDEX usage_wait_person ON usage_waits(person_id,product) WHERE ended_at IS NULL;
CREATE INDEX usage_wait_resumes ON usage_waits(resumes_at) WHERE ended_at IS NULL;
CREATE INDEX usage_wait_pending ON usage_waits(ended_at) WHERE back_told_at IS NULL AND product='goals';
CREATE TABLE usage_gift_delivery (
  gift_id text PRIMARY KEY,
  offered_at timestamptz NOT NULL
);

COMMIT;

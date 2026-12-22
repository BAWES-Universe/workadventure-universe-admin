-- A wait belongs to the person, even when several Bricks are scheduled.
-- Delivery attempts are leases. The ID of a retry never changes.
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

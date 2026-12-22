-- Adds a table that points at meter_events, the table every reply, App use and computer minute writes to. The foreign key takes a SHARE ROW EXCLUSIVE
-- lock on it, so a long transaction on meter_events would make this wait with no end while every new meter write queued behind it. The 5 s limit makes the
-- deploy fail instead, before anything is changed. If it fails that way: prisma migrate resolve --rolled-back 20261218182000_instant_meter_corrections,
-- then deploy again in a quieter moment.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Keep each Instant fee and receipt snapshot alongside the original use.
CREATE TABLE "instant_meter_corrections" (
    "id" BIGSERIAL PRIMARY KEY,
    "event_id" VARCHAR(255) NOT NULL REFERENCES "meter_events"("event_id") ON DELETE CASCADE ON UPDATE CASCADE,
    "recorded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cost_micros" BIGINT NOT NULL,
    "basis" VARCHAR(16) NOT NULL,
    "detail" JSONB NOT NULL
);
CREATE INDEX "instant_meter_corrections_event_id_id_idx" ON "instant_meter_corrections"("event_id", "id");

-- Present one effective line at the original date. The lookup is restricted
-- to Instant runs and uses the sequence even for equal or backdated timestamps.
CREATE VIEW current_meter_events AS
SELECT e.id, e.event_id, e.kind, e.pool, e.occurred_at, e.recorded_at,
       e.person_key, e.person_id, e.bot_id, e.brick, e.payer_kind, e.payer_person_id,
       e.route, e.job_id, e.quantity, e.unit,
       COALESCE(c.cost_micros, e.cost_micros) AS cost_micros,
       COALESCE(c.basis, e.basis) AS basis, e.settled_at, e.source_ref,
       COALESCE(c.detail, e.detail) AS detail
FROM meter_events e
LEFT JOIN LATERAL (
    SELECT cost_micros, basis, detail FROM instant_meter_corrections
    WHERE e.kind = 'app_use' AND e.route = 'instant' AND event_id = e.event_id
    ORDER BY id DESC LIMIT 1
) c ON TRUE;

COMMIT;

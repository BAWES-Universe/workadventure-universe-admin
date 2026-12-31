-- CreateTable
CREATE TABLE "brick_friend_offers" (
    "id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "friend_id" TEXT NOT NULL,
    "brick_id" TEXT NOT NULL,
    "room_id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "question" VARCHAR(300) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "dismissed" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "brick_friend_offers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "brick_friend_asks" (
    "id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "asker_id" TEXT NOT NULL,
    "request_key" TEXT NOT NULL,
    "open_key" TEXT,
    "question" VARCHAR(300) NOT NULL,
    "rev1" INTEGER NOT NULL,
    "rev2" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "quiet" BOOLEAN NOT NULL DEFAULT false,
    "stopped_at" TIMESTAMP(3),
    "topic" TEXT,
    "category" TEXT,
    "draft" TEXT,
    "digest" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "calendar_seal" TEXT,
    "answer" TEXT,
    "sent_at" TIMESTAMP(3),
    "automatic" BOOLEAN NOT NULL DEFAULT false,
    "remembered" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "brick_friend_asks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "brick_friend_notices" (
    "id" TEXT NOT NULL,
    "offer_id" TEXT,
    "connection_id" TEXT,
    "ask_id" TEXT,
    "kind" TEXT NOT NULL,
    "due_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lease" TEXT,
    "lease_until" TIMESTAMP(3),
    "done_at" TIMESTAMP(3),
    "event_id" TEXT,

    CONSTRAINT "brick_friend_notices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "brick_friend_offers_friend_id_idx" ON "brick_friend_offers"("friend_id");

-- CreateIndex
CREATE INDEX "brick_friend_offers_brick_id_idx" ON "brick_friend_offers"("brick_id");

-- CreateIndex
CREATE UNIQUE INDEX "brick_friend_offers_owner_id_event_id_key" ON "brick_friend_offers"("owner_id", "event_id");

-- CreateIndex
CREATE UNIQUE INDEX "brick_friend_asks_open_key_key" ON "brick_friend_asks"("open_key");

-- CreateIndex
CREATE INDEX "brick_friend_asks_connection_id_created_at_idx" ON "brick_friend_asks"("connection_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "brick_friend_asks_asker_id_request_key_key" ON "brick_friend_asks"("asker_id", "request_key");

-- CreateIndex
CREATE INDEX "brick_friend_notices_done_at_due_at_idx" ON "brick_friend_notices"("done_at", "due_at");

-- CreateIndex
CREATE UNIQUE INDEX "brick_friend_notices_offer_id_kind_key" ON "brick_friend_notices"("offer_id", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "brick_friend_notices_connection_id_kind_key" ON "brick_friend_notices"("connection_id", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "brick_friend_notices_ask_id_kind_key" ON "brick_friend_notices"("ask_id", "kind");

-- AddForeignKey
ALTER TABLE "brick_friend_offers" ADD CONSTRAINT "brick_friend_offers_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_friend_offers" ADD CONSTRAINT "brick_friend_offers_friend_id_fkey" FOREIGN KEY ("friend_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_friend_offers" ADD CONSTRAINT "brick_friend_offers_brick_id_fkey" FOREIGN KEY ("brick_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_friend_asks" ADD CONSTRAINT "brick_friend_asks_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "brick_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_friend_notices" ADD CONSTRAINT "brick_friend_notices_offer_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "brick_friend_offers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_friend_notices" ADD CONSTRAINT "brick_friend_notices_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "brick_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_friend_notices" ADD CONSTRAINT "brick_friend_notices_ask_id_fkey" FOREIGN KEY ("ask_id") REFERENCES "brick_friend_asks"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One writer opens a question. Even a second writer with a different request key
-- must acquire the same ordered pair's unique slot. All answers go through approval.
ALTER TABLE brick_friend_asks ADD CONSTRAINT brick_friend_result CHECK (
    (answer IS NULL) = (sent_at IS NULL)
    AND (answer IS NULL OR (open_key IS NULL AND stopped_at IS NULL AND NOT quiet
         AND digest IS NOT NULL AND draft IS NOT NULL AND draft = answer AND sent_at < expires_at))
    AND (stopped_at IS NULL OR open_key IS NULL)
    AND (NOT automatic OR (calendar_seal IS NOT NULL AND topic = 'availability'))
);
ALTER TABLE brick_friend_notices ADD CONSTRAINT brick_friend_pointer CHECK (
    num_nonnulls(offer_id, connection_id, ask_id) = 1 AND
    ((offer_id IS NOT NULL AND kind = 'offer') OR
     (connection_id IS NOT NULL AND kind IN ('request', 'expired')) OR
     (ask_id IS NOT NULL AND kind IN ('draft','waiting','result')))
);

CREATE FUNCTION brick_friend_open() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    pair brick_connections%ROWTYPE;
BEGIN
    SELECT * INTO STRICT pair FROM brick_connections WHERE id = NEW.connection_id FOR UPDATE;
    IF pair.accepted_at IS NULL OR pair.live_key IS NULL OR
       NEW.asker_id NOT IN (pair.user1_id, pair.user2_id) THEN
        RAISE EXCEPTION 'Connection unavailable';
    END IF;
    NEW.open_key := pair.live_key;
    NEW.quiet := CASE WHEN NEW.asker_id = pair.user1_id THEN pair.share2 ELSE pair.share1 END = 'never';
    SELECT ai_assignment_rev INTO STRICT NEW.rev1 FROM bots WHERE id = pair.brick1_id;
    SELECT ai_assignment_rev INTO STRICT NEW.rev2 FROM bots WHERE id = pair.brick2_id;
    UPDATE brick_friend_offers SET dismissed = true
        WHERE id = NEW.request_key AND owner_id = NEW.asker_id;
    RETURN NEW;
END;
$$;
CREATE TRIGGER brick_friend_open BEFORE INSERT ON brick_friend_asks
    FOR EACH ROW EXECUTE FUNCTION brick_friend_open();

CREATE FUNCTION brick_friend_queue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO brick_friend_notices(id, ask_id, kind, due_at) VALUES
          (gen_random_uuid()::text, NEW.id, 'waiting', NEW.created_at),
          (gen_random_uuid()::text, NEW.id, 'draft', NEW.created_at),
          (gen_random_uuid()::text, NEW.id, 'result', NEW.expires_at);
    ELSIF OLD.sent_at IS NULL AND NEW.sent_at IS NOT NULL THEN
        UPDATE brick_friend_notices SET due_at = NEW.sent_at WHERE ask_id = NEW.id AND kind = 'result';
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER brick_friend_queue AFTER INSERT OR UPDATE OF sent_at ON brick_friend_asks
    FOR EACH ROW EXECUTE FUNCTION brick_friend_queue();

-- The original question and acceptance commit together, even during a rolling upgrade
-- when an earlier application worker handles the acceptance. Keep a single timer for
-- refused and silent requests. The seven-day rule matches the invitation in PR 1.
-- https://docs.github.com/en/organizations/managing-membership-in-your-organization/inviting-users-to-join-your-organization
CREATE FUNCTION brick_friend_consent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        UPDATE brick_friend_offers SET dismissed = true
            WHERE id = NEW.request_key AND owner_id = NEW.requested_by_id;
    END IF;
    IF NEW.ended_at IS NOT NULL THEN
        UPDATE brick_friend_asks SET stopped_at = NEW.ended_at, open_key = NULL, draft = NULL,
           digest = NULL, calendar_seal = NULL WHERE connection_id = NEW.id AND open_key IS NOT NULL;
    ELSIF NEW.accepted_at IS NULL THEN
        INSERT INTO brick_friend_notices(id, connection_id, kind, due_at) VALUES
          (gen_random_uuid()::text, NEW.id, 'request', NEW.created_at),
          (gen_random_uuid()::text, NEW.id, 'expired', NEW.expires_at)
        ON CONFLICT (connection_id, kind) DO NOTHING;
    ELSIF TG_OP = 'INSERT' OR OLD.accepted_at IS NULL THEN
        INSERT INTO brick_friend_asks(id, connection_id, asker_id, question, request_key, created_at, expires_at)
            VALUES(gen_random_uuid()::text, NEW.id, NEW.requested_by_id, NEW.first_question,
                   'first:' || NEW.id, NEW.accepted_at, NEW.accepted_at + interval '7 days');
    ELSE
        UPDATE brick_friend_asks SET quiet = true, draft = NULL, digest = NULL, calendar_seal = NULL
           WHERE connection_id = NEW.id AND open_key IS NOT NULL
             AND ((NEW.share1 = 'never' AND asker_id = NEW.user2_id)
               OR (NEW.share2 = 'never' AND asker_id = NEW.user1_id));
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER brick_friend_consent AFTER INSERT OR UPDATE ON brick_connections
    FOR EACH ROW EXECUTE FUNCTION brick_friend_consent();

-- Include still-live requests and consents created between the two additive migrations.
UPDATE brick_connections SET live_key = live_key WHERE live_key IS NOT NULL AND accepted_at IS NULL;
INSERT INTO brick_friend_asks(id, connection_id, asker_id, question, request_key, created_at, expires_at)
    SELECT gen_random_uuid()::text, id, requested_by_id, first_question, 'first:' || id,
       accepted_at, accepted_at + interval '7 days'
    FROM brick_connections WHERE live_key IS NOT NULL AND accepted_at IS NOT NULL
    ON CONFLICT (asker_id, request_key) DO NOTHING;

-- Off, delete and key changes invalidate even a lease already held by the runner.
-- The outward waiting period is unchanged. Hard deletion cascades through the pair.
CREATE FUNCTION brick_friend_retire() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE brick_friend_asks a SET quiet = true, draft = NULL, digest = NULL, calendar_seal = NULL
      FROM brick_connections c WHERE a.connection_id = c.id AND a.open_key IS NOT NULL
        AND (c.brick1_id = OLD.id OR c.brick2_id = OLD.id);
    UPDATE brick_friend_offers SET dismissed = true WHERE brick_id = OLD.id AND NOT dismissed;
    RETURN NULL;
END;
$$;
CREATE TRIGGER brick_friend_retire AFTER UPDATE OF enabled, deleted_at, ai_provider_ref, ai_assignment_rev, owner_id ON bots
 FOR EACH ROW WHEN (NOT NEW.enabled OR NEW.deleted_at IS NOT NULL
     OR NEW.ai_provider_ref IS DISTINCT FROM OLD.ai_provider_ref
     OR NEW.ai_assignment_rev <> OLD.ai_assignment_rev OR NEW.owner_id IS DISTINCT FROM OLD.owner_id)
 EXECUTE FUNCTION brick_friend_retire();

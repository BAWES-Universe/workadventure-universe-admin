-- Open screen sockets that may send the person's input to a Brick's computer, one row each. A hand back waits for these (acknowledged closed, or run out)
-- instead of always waiting out the one lease on brick_computers.human_input_until.
CREATE TABLE "brick_input_sockets" (
    "id" VARCHAR(64) NOT NULL,
    "bot_id" TEXT NOT NULL,
    "epoch" INTEGER NOT NULL,
    "until" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "brick_input_sockets_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "brick_input_sockets_bot_id_idx" ON "brick_input_sockets"("bot_id");

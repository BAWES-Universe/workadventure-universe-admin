-- When a notification that goes out at most once in a while last reached someone (game #863).
CREATE TABLE "push_sends" (
    "user_id" TEXT NOT NULL,
    "tag" VARCHAR(255) NOT NULL,
    "sent_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "push_sends_pkey" PRIMARY KEY ("user_id","tag")
);

ALTER TABLE "push_sends" ADD CONSTRAINT "push_sends_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

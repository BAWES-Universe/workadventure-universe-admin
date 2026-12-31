-- Who met a stop goes with their account.
DELETE FROM "stop_seen" WHERE "person_id" NOT IN (SELECT "id" FROM "users");
ALTER TABLE "stop_seen" ADD CONSTRAINT "stop_seen_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

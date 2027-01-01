-- "Your place": the private room an account is given when it signs up. Rooms that exist stay ordinary rooms.
ALTER TABLE "rooms" ADD COLUMN "is_place" BOOLEAN NOT NULL DEFAULT false;
-- Accounts that sign up from now on are due one until it is made. Accounts that exist are not.
ALTER TABLE "users" ADD COLUMN "place_due" BOOLEAN NOT NULL DEFAULT false;

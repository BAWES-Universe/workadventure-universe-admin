-- "Your place": the private room an account is given when it signs up. Rooms that exist stay ordinary rooms.
ALTER TABLE "rooms" ADD COLUMN "is_place" BOOLEAN NOT NULL DEFAULT false;

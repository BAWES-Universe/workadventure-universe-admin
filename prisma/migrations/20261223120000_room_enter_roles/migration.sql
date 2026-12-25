-- "Who can enter": the roles a private room is open to. Empty keeps today's rule (everyone who joined the world).
ALTER TABLE "rooms" ADD COLUMN "enter_role_ids" TEXT[] DEFAULT ARRAY[]::TEXT[];

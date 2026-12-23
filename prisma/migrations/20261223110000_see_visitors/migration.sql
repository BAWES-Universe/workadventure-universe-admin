-- A "See visitors" permission (bit 20, 1048576; bit 19 is "Call" in bot rules and is never a role permission): who came to a universe, world or room. Until now that was fixed to the
-- universe's owner and the admin and editor tags.
--
-- The built-in Admin (which always has every permission) and Editor get it, so whoever saw visitors before still does.
-- Member, Everyone and custom roles do not: a universe ticks it where it wants it. "|" sets the bit and keeps whatever
-- else the role already had, so running it twice changes nothing more.
UPDATE "roles"
SET "permissions" = "permissions" | 1048576, "updated_at" = now()
WHERE "built_in" = true AND "key" IN ('admin', 'editor');

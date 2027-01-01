-- An App of the directory may use its own sign-in (the super admin's Apps page). Additive: every row there today stays as it is.
-- Whether new sign-ins use it is kept apart from "enabled", which means "on the App list": these rows are not on it.
ALTER TABLE "app_catalog_entries" ADD COLUMN "own_sign_in" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "app_catalog_entries" ADD COLUMN "own_sign_in_on" BOOLEAN NOT NULL DEFAULT false;

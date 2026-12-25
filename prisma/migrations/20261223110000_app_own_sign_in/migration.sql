-- An App of the directory may use its own sign-in (the super admin's Apps page). Additive: every row there today stays as it is.
ALTER TABLE "app_catalog_entries" ADD COLUMN "own_sign_in" BOOLEAN NOT NULL DEFAULT false;

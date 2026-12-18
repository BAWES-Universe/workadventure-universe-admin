-- A nullable addition: forms opened before this release keep working as before. Holds the "not this key" check a Brick wrote for its setup, kept off the form's own definition.
SET lock_timeout = '5s';

ALTER TABLE "app_key_requests" ADD COLUMN "declared_check" JSONB;

RESET lock_timeout;

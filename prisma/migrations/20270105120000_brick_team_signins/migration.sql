-- A team sign-in has its own provider identity, outside the list of a person's Apps.
CREATE TABLE "brick_team_signins" (
    "app_id" TEXT NOT NULL,
    "started_by_id" TEXT NOT NULL,
    "person" TEXT NOT NULL,
    "provider_account_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "external_id" TEXT,
    "confirmed_at" TIMESTAMP(3),
    CONSTRAINT "brick_team_signins_pkey" PRIMARY KEY ("app_id"),
    CONSTRAINT "brick_team_signins_kind" CHECK ("kind" IN ('signIn','setup'))
);
CREATE UNIQUE INDEX "brick_team_signins_person_key" ON "brick_team_signins"("person");
CREATE UNIQUE INDEX "brick_team_signins_provider_account_id_key" ON "brick_team_signins"("provider_account_id");
CREATE INDEX "brick_team_signins_started_by_id_idx" ON "brick_team_signins"("started_by_id");
ALTER TABLE "brick_team_signins" ADD CONSTRAINT "brick_team_signins_app_id_fkey" FOREIGN KEY ("app_id") REFERENCES "brick_team_apps"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "brick_team_signins" ADD CONSTRAINT "brick_team_signins_started_by_id_fkey" FOREIGN KEY ("started_by_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE TABLE "brick_team_retirements" (
    "provider_account_id" TEXT NOT NULL,
    "ended_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "brick_team_retirements_pkey" PRIMARY KEY ("provider_account_id")
);
CREATE FUNCTION "retire_brick_team_signin"() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "brick_team_retirements" ("provider_account_id") VALUES (OLD."provider_account_id") ON CONFLICT DO NOTHING;
  RETURN OLD;
END;
$$;
CREATE TRIGGER "brick_team_signin_retired" AFTER DELETE ON "brick_team_signins" FOR EACH ROW EXECUTE FUNCTION "retire_brick_team_signin"();
-- A runner can still stop during image preparation. Only the final outbound request closes this window.
ALTER TABLE "brick_team_posts" ADD COLUMN "publishing_at" TIMESTAMP(3);

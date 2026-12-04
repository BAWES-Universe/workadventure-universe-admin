-- 20261202120000_provider_apps gave every ready-made connection that recorded no kind 'setup' (while a super admin's setup of the App stood) or
-- 'signIn'. A connection with no account (provider_account_id NULL: an App that needs no sign-in) was never made through a sign-in or a setup:
-- it is 'none', priced at the managed rate, as this release records it when it is made. A stale setup saved for a no-sign-in App never applies
-- to it (lib/provider-apps/resolve.ts). A connection with an account keeps what it was given.
UPDATE "app_connections" SET "connect_kind" = 'none'
WHERE "source" = 'ready_made' AND "provider_account_id" IS NULL AND "connect_kind" IN ('setup', 'signIn');

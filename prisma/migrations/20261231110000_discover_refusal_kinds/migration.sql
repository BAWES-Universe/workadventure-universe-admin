-- A refusal by the Discover check says which kind of work it is (lib/discover-reasons.ts).
SET lock_timeout = '5s';

ALTER TABLE "discover_items" DROP CONSTRAINT "discover_items_universe_hold";
ALTER TABLE "discover_items" ADD CONSTRAINT "discover_items_universe_hold" CHECK ("universe_hold" IS NULL OR "universe_hold" IN (
  'policy', 'policy_scam', 'policy_hate', 'policy_violence', 'policy_sexual', 'does_not_load', 'cover_mismatch', 'details_missing'));

ALTER TABLE "discover_holds" DROP CONSTRAINT "discover_holds_reason";
ALTER TABLE "discover_holds" ADD CONSTRAINT "discover_holds_reason" CHECK ("reason" IN (
  'policy', 'policy_scam', 'policy_hate', 'policy_violence', 'policy_sexual', 'does_not_load', 'cover_mismatch', 'details_missing'));

ALTER TABLE "discover_listings" DROP CONSTRAINT "discover_listings_held_reason";
ALTER TABLE "discover_listings" ADD CONSTRAINT "discover_listings_held_reason" CHECK ("held_reason" IS NULL OR "held_reason" IN (
  'policy', 'policy_scam', 'policy_hate', 'policy_violence', 'policy_sexual', 'does_not_load', 'cover_mismatch', 'details_missing'));

ALTER TABLE "discover_listings" DROP CONSTRAINT "discover_listings_reason";
ALTER TABLE "discover_listings" ADD CONSTRAINT "discover_listings_reason" CHECK ("reason_code" IS NULL OR "reason_code" IN (
  'policy', 'policy_scam', 'policy_hate', 'policy_violence', 'policy_sexual', 'does_not_load', 'cover_mismatch', 'details_missing',
  'check_unavailable', 'coverage_missing', 'too_large',
  'partly_read_code', 'partly_read_embed', 'partly_read_long', 'secret_found',
  'owner_off', 'unpublished', 'access_narrowed', 'new_version', 'unavailable'));

RESET lock_timeout;

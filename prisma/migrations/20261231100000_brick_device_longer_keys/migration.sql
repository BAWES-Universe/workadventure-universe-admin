-- A second kind of device key (RSA) is written longer than the first (P-256). Widening a varchar rewrites no row and no
-- index. A transaction that holds one of these tables stops the deploy after 5 s.
SET lock_timeout = '5s';

ALTER TABLE "brick_devices" ALTER COLUMN "public_key" TYPE VARCHAR(600);
ALTER TABLE "brick_device_pairings" ALTER COLUMN "public_key" TYPE VARCHAR(600);
ALTER TABLE "brick_device_challenges" ALTER COLUMN "public_key" TYPE VARCHAR(600);

RESET lock_timeout;

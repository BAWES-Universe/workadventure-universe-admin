-- For a database that ran the first form of the disconnect migration, where this note was 200 characters.
SET lock_timeout = '5s';
ALTER TABLE "app_account_searches" ALTER COLUMN "last_error" TYPE TEXT;
RESET lock_timeout;

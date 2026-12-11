-- A key for one GitHub repository (Brick permission card, mock approved by Khalid 7 Dec 2026): a token the person made on GitHub for
-- just one repository, used for it instead of the sign-in. Encrypted, never shown again; it goes with the GitHub connection.
CREATE TABLE "github_repo_keys" (
    "id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "repo" VARCHAR(140) NOT NULL,
    "key_cipher" TEXT NOT NULL,
    "login" VARCHAR(100),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "github_repo_keys_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "github_repo_keys_connection_id_repo_key" ON "github_repo_keys"("connection_id", "repo");

ALTER TABLE "github_repo_keys" ADD CONSTRAINT "github_repo_keys_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "app_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

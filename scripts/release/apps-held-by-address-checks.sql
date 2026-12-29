-- Read only. Run BEFORE the release that turns the address checks on: the Apps connected today that will be held until their owner
-- gives another address (http, a key or password in the address, or a `#`). Names and owners only, never the address.
SELECT 'connection' AS kind, c."name", c."owner_id" AS owner_id, c."id"
FROM "app_connections" c
WHERE c."kind" = 'mcp' AND c."source" IN ('listed', 'link')
  AND (c."server_url" !~* '^https://' OR c."server_url" ~ '#' OR c."server_url" ~* '^https://[^/?#]*@'
    OR c."server_url" ~* '[?&](access_token|refresh_token|client_secret|token|api[_-]?key|password|authorization|code)=')
UNION ALL
SELECT 'on a Brick', s."name", b."owner_id", s."id"
FROM "bot_mcp_servers" s JOIN "bots" b ON b."id" = s."bot_id"
WHERE s."connection_id" IS NULL AND b."deleted_at" IS NULL
  AND (s."server_url" !~* '^https://' OR s."server_url" ~ '#' OR s."server_url" ~* '^https://[^/?#]*@'
    OR s."server_url" ~* '[?&](access_token|refresh_token|client_secret|token|api[_-]?key|password|authorization|code)=')
ORDER BY 1, 2;

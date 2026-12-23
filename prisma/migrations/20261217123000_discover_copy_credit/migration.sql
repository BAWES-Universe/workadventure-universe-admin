-- A copy made before the public credit rule kept the name of the maker's Brick and showed it to the person who copied the page.
-- A new copy taken from outside stores the public credit, so give those older ones the protective one. Data only: no table changes.
--
-- Left as they are: a copy made by the Brick's own owner, and a copy made directly from an original of the copier's own. Whether a
-- copier was in the chat the page was made in is not kept, so every other copy gets the protective name. This cannot be undone.
UPDATE "artifacts" AS c
SET "maker_name" = 'A Universe member'
WHERE c."copied_from_id" IS NOT NULL
  AND c."maker_name" NOT IN ('A Universe member', 'A deleted Brick')
  AND NOT EXISTS (SELECT 1 FROM "bots" b WHERE b."id" = c."maker_bot_id" AND b."owner_id" = c."owner_id")
  AND NOT EXISTS (SELECT 1 FROM "artifacts" s WHERE s."id" = c."copied_from_id" AND s."owner_id" = c."owner_id" AND s."copied_from_id" IS NULL);

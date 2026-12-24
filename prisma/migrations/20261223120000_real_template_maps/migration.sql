-- Real maps in the room template list. Production does not run the seed, so rows that are already there change here.
-- A fresh database has no templates yet: every statement below then does nothing and the seed creates the rows.
-- Rooms keep the map they have: a room holds its own map link, and no rooms row is touched.

-- 1. The empty island was shown with a picture of a different place.
UPDATE "room_template_maps"
SET "preview_image_url" = 'https://bawes-universe.github.io/universe-maps/templates/previews/empty-island.jpg', "updated_at" = now()
WHERE "map_url" = 'https://bawes-universe.github.io/universe-maps/universe-empty.tmj'
  AND "preview_image_url" = 'https://bawes-universe.github.io/universe-maps/universe-empty.png';

UPDATE "room_template_maps"
SET "description" = 'An open stone square with room for a crowd.', "updated_at" = now()
WHERE "description" = 'Stage with audience seating and broadcast focus.'
  AND "map_url" = 'https://bawes-universe.github.io/universe-maps/universe-empty.tmj';

-- 2. The new maps, for each template that exists. A map already there under the same name is left as it is.
-- 3. The placeholders these replace leave the list, only in a template that just got new maps: running this again by
-- hand does not switch off a placeholder that someone has switched back on. The rows stay, so rooms made from them
-- still say which map they started from. A placeholder is one of these four entries on the empty island (the seed's) or
-- on the outside test map the live list points them at; one pointed at any other map stays listed.
WITH added AS (
INSERT INTO "room_template_maps"
  ("id", "template_id", "slug", "name", "description", "map_url", "preview_image_url", "size_label",
   "recommended_world_tags", "author_id", "order", "created_at", "updated_at")
SELECT gen_random_uuid()::text, t."id", m.slug, m.name, m.description,
  'https://bawes-universe.github.io/universe-maps/' || m.map_path,
  'https://bawes-universe.github.io/universe-maps/templates/previews/' || m.picture || '.jpg',
  m.size_label, m.tags, m.author_id, m.position, now(), now()
FROM (VALUES
  ('work-room', 'maker-workshop', 'Maker Workshop', 'An open workshop floor with benches and side rooms.',
   'templates/2026-10-11-path-repairs/workshop-walkability-r3-review2/map32/map.tmj', 'maker-workshop',
   'Medium', ARRAY['staff', 'admin'], 'author-studio-atlas', 0),
  ('work-room', 'mission-control', 'Mission Control', 'A control room with a wall of screens and rows of desks.',
   'templates/2026-10-11-r1/operations/map32/map.tmj', 'mission-control',
   'Medium', ARRAY[]::text[], 'author-studio-atlas', 1),
  ('social-room', 'lantern-souk', 'Lantern Souk', 'A market square at dusk with stalls around a fountain.',
   'templates/2026-10-11-path-repairs/souk-floor-r8b/map32/lantern-souk-bazaar-r5.tmj', 'lantern-souk',
   'Large', ARRAY[]::text[], 'author-universe-core', 0),
  ('social-room', 'tea-garden', 'Tea Garden', 'Tables by the water, a tea pavilion and a gazebo.',
   'templates/2026-10-11-r1/waterside-cafe/willow-quay-tea-garden.tmj', 'tea-garden',
   'Medium', ARRAY[]::text[], 'author-universe-core', 1),
  ('knowledge-room', 'olive-academy', 'Olive Academy', 'A classroom with rows of seats, two study rooms and a courtyard.',
   'templates/2026-10-11-path-repairs/academy-floor-r7/map32/map.tmj', 'olive-academy',
   'Medium', ARRAY[]::text[], 'author-universe-core', 0),
  ('knowledge-room', 'quiet-observatory', 'Quiet Observatory', 'A telescope hall with desks on one side and seats on the other.',
   'templates/2026-10-11-r1/research-observatory/map32/map.tmj', 'quiet-observatory',
   'Medium', ARRAY[]::text[], 'author-universe-core', 1)
) AS m(template_slug, slug, name, description, map_path, picture, size_label, tags, author_id, position)
JOIN "room_templates" t ON t."slug" = m.template_slug
ON CONFLICT ("template_id", "slug") DO NOTHING
RETURNING "template_id"
)
UPDATE "room_template_maps" AS old
SET "is_active" = false, "updated_at" = now()
FROM "room_templates" t
WHERE old."template_id" = t."id"
  AND old."template_id" IN (SELECT "template_id" FROM added)
  AND old."map_url" IN (
    'https://bawes-universe.github.io/universe-maps/universe-empty.tmj',
    'https://bozbyte.github.io/boz-test/space.tmj')
  AND (t."slug", old."slug") IN (
    ('work-room', 'standard'), ('work-room', 'support-desk'), ('social-room', 'lounge'), ('knowledge-room', 'classroom'));

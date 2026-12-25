-- Real maps in the room template list. Production does not run the seed, so rows that are already there change here.
-- Every change to an existing row only happens where it still reads as it was seeded: what an admin changed stays.
-- A fresh database has no templates yet: every statement below then does nothing and the seed creates the rows.
-- Rooms keep the map they have: a room holds its own map link, and no rooms row is touched.

-- A short line under a map's picture on "Pick a map".
ALTER TABLE "room_template_maps" ADD COLUMN IF NOT EXISTS "tagline" TEXT;

-- 1. The empty islands and the auditorium were shown with pictures of different places.
UPDATE "room_template_maps"
SET "preview_image_url" = 'https://bawes-universe.github.io/universe-maps/templates/previews/auditorium.jpg', "updated_at" = now()
WHERE "map_url" = 'https://bawes-universe.github.io/universe-maps/adventure.tmj'
  AND "preview_image_url" = 'https://bawes-universe.github.io/universe-maps/adventure.png';

UPDATE "room_template_maps"
SET "preview_image_url" = 'https://bawes-universe.github.io/universe-maps/templates/previews/empty-island-wide.jpg', "updated_at" = now()
WHERE "map_url" = 'https://bawes-universe.github.io/universe-maps/universe-empty-wide.tmj'
  AND "preview_image_url" = 'https://bawes-universe.github.io/universe-maps/universe-empty-wide.png';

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
-- A template is known by the placeholder it holds, else by its seeded name: a live list may have named it otherwise.
WITH target AS (
SELECT v.template_slug, v.placeholders, COALESCE(
  (SELECT p."template_id" FROM "room_template_maps" p WHERE p."slug" = ANY (v.placeholders) AND p."map_url" IN (
    'https://bawes-universe.github.io/universe-maps/universe-empty.tmj', 'https://bozbyte.github.io/boz-test/space.tmj')
   ORDER BY (p."map_url" = 'https://bozbyte.github.io/boz-test/space.tmj') DESC, p."created_at", p."id" LIMIT 1),
  (SELECT t."id" FROM "room_templates" t WHERE t."slug" = v.template_slug)) AS template_id
FROM (VALUES
  ('work-room', ARRAY['standard', 'support-desk']),
  ('social-room', ARRAY['lounge']),
  ('knowledge-room', ARRAY['classroom'])
) AS v(template_slug, placeholders)
), added AS (
INSERT INTO "room_template_maps"
  ("id", "template_id", "slug", "name", "tagline", "description", "map_url", "preview_image_url", "size_label",
   "recommended_world_tags", "author_id", "order", "created_at", "updated_at")
SELECT gen_random_uuid()::text, target.template_id, m.slug, m.name, m.tagline, m.description,
  'https://bawes-universe.github.io/universe-maps/' || m.map_path,
  'https://bawes-universe.github.io/universe-maps/templates/previews/' || m.picture || '.jpg',
  m.size_label, m.tags, m.author_id, m.position, now(), now()
FROM (VALUES
  ('work-room', 'maker-workshop', 'Maker Workshop', 'Benches and side rooms', 'An open workshop floor with benches and side rooms.',
   'templates/2026-10-11-path-repairs/workshop-walkability-r3-review2/map32/map.tmj', 'maker-workshop',
   'Medium', ARRAY['staff', 'admin'], 'author-studio-atlas', 0),
  ('work-room', 'mission-control', 'Mission Control', 'Wall of screens and desks', 'A control room with a wall of screens and rows of desks.',
   'templates/2026-10-11-r1/operations/map32/map.tmj', 'mission-control',
   'Medium', ARRAY[]::text[], 'author-studio-atlas', 1),
  ('social-room', 'lantern-souk', 'Lantern Souk', 'Market square at dusk', 'A market square at dusk with stalls around a fountain.',
   'templates/2026-10-11-path-repairs/souk-floor-r8b/map32/lantern-souk-bazaar-r5.tmj', 'lantern-souk',
   'Large', ARRAY[]::text[], 'author-universe-core', 0),
  ('social-room', 'tea-garden', 'Tea Garden', 'Tables by the water', 'Tables by the water, a tea pavilion and a gazebo.',
   'templates/2026-10-11-r1/waterside-cafe/willow-quay-tea-garden.tmj', 'tea-garden',
   'Medium', ARRAY[]::text[], 'author-universe-core', 1),
  ('knowledge-room', 'olive-academy', 'Olive Academy', 'Classroom and study rooms', 'A classroom with rows of seats, two study rooms and a courtyard.',
   'templates/2026-10-11-path-repairs/academy-floor-r7/map32/map.tmj', 'olive-academy',
   'Medium', ARRAY[]::text[], 'author-universe-core', 0),
  ('knowledge-room', 'quiet-observatory', 'Quiet Observatory', 'Telescope hall and desks', 'A telescope hall with desks on one side and seats on the other.',
   'templates/2026-10-11-r1/research-observatory/map32/map.tmj', 'quiet-observatory',
   'Medium', ARRAY[]::text[], 'author-universe-core', 1)
) AS m(template_slug, slug, name, tagline, description, map_path, picture, size_label, tags, author_id, position)
JOIN target ON target.template_slug = m.template_slug AND target.template_id IS NOT NULL
ON CONFLICT ("template_id", "slug") DO NOTHING
RETURNING "template_id"
)
UPDATE "room_template_maps" AS old
SET "is_active" = false, "updated_at" = now()
FROM target
WHERE old."template_id" = target.template_id
  AND old."slug" = ANY (target.placeholders)
  AND old."template_id" IN (SELECT "template_id" FROM added)
  AND old."map_url" IN (
    'https://bawes-universe.github.io/universe-maps/universe-empty.tmj',
    'https://bozbyte.github.io/boz-test/space.tmj');

-- The four entries on the outside map are one map: it says what it looks like and what it was listed as. Each of the
-- name, the words and the picture changes only where it is still the seeded one.
UPDATE "room_template_maps" AS old
SET
  "name" = CASE WHEN old."name" = seeded.name THEN 'Green ring in space' ELSE old."name" END,
  "description" = CASE WHEN old."description" IS NULL OR old."description" = seeded.description
    THEN 'Was listed as Standard, Support Desk, Lounge and Classroom.' ELSE old."description" END,
  "preview_image_url" = CASE WHEN old."preview_image_url" IS NULL
      OR old."preview_image_url" = 'https://bawes-universe.github.io/universe-maps/universe-empty.png'
    THEN 'https://bawes-universe.github.io/universe-maps/templates/previews/green-ring.jpg' ELSE old."preview_image_url" END,
  "updated_at" = now()
FROM (VALUES
  ('standard', 'Work Room — Standard', 'Balanced layout with desk clusters and ops wall.'),
  ('support-desk', 'Work Room — Support Desk', 'Front-facing desk layout for handling traffic.'),
  ('lounge', 'Social Room — Lounge', 'Open lounge with informal seating.'),
  ('classroom', 'Knowledge Room — Classroom', 'Presentation-oriented classroom layout.')
) AS seeded(slug, name, description)
WHERE old."slug" = seeded.slug AND old."map_url" = 'https://bozbyte.github.io/boz-test/space.tmj' AND NOT old."is_active";

-- 4. The names and short lines the picture shows, for the maps that were already listed.
UPDATE "room_template_maps" SET "name" = 'Empty Room', "tagline" = 'Build it yourself', "updated_at" = now()
WHERE "name" = 'Empty Room — Default' AND "map_url" = 'https://bawes-universe.github.io/universe-maps/universe-empty.tmj';

UPDATE "room_template_maps" SET "name" = 'Empty Room, wide', "tagline" = 'More space to build', "updated_at" = now()
WHERE "name" = 'Empty Room — Wide' AND "map_url" = 'https://bawes-universe.github.io/universe-maps/universe-empty-wide.tmj';

UPDATE "room_template_maps" SET "name" = 'Auditorium',
  "tagline" = CASE WHEN "map_url" LIKE '%/adventure.tmj' THEN 'Rows of seats and a stage' ELSE 'Room for a crowd' END,
  "updated_at" = now()
WHERE "name" = 'Event Room — Auditorium';

-- 5. The categories are the filters on "Pick a map": Learn, Work, Meet, Events, Empty.
UPDATE "room_template_categories" AS c
SET "name" = v.name, "order" = CASE WHEN c."order" = v.old_order THEN v.new_order ELSE c."order" END, "updated_at" = now()
FROM (VALUES
  ('knowledge', 'Knowledge Rooms', 'Learn', 4, 1),
  ('work', 'Work Rooms', 'Work', 2, 2),
  ('social', 'Social Rooms', 'Meet', 3, 3),
  ('event', 'Event & Stage Rooms', 'Events', 5, 4),
  ('empty', 'Empty & Primitive', 'Empty', 1, 5)
) AS v(slug, old_name, name, old_order, new_order)
WHERE c."slug" = v.slug AND c."name" = v.old_name;

-- Discover categories and tags (31 Dec 2026): twenty categories, a second category and up to five tags per item.
-- Nothing is re-sorted: items keep their category and get a second one and tags at their next publish.
SET lock_timeout = '5s';

ALTER TABLE "discover_items"
  ADD COLUMN "second_auto_id" TEXT,
  ADD COLUMN "maker_second_state" VARCHAR(12) NOT NULL DEFAULT 'unanswered',
  ADD COLUMN "maker_second_id" TEXT,
  ADD COLUMN "auto_tags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  -- Whether the maker has answered for tags: an empty list is then an answer too ("no tags")
  ADD COLUMN "tags_by_maker" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "maker_tags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "discover_items"
  ADD CONSTRAINT "discover_items_maker_second" CHECK (
    "maker_second_state" IN ('unanswered', 'shelf', 'none') AND (("maker_second_state" = 'shelf') = ("maker_second_id" IS NOT NULL))
  ),
  ADD CONSTRAINT "discover_items_tags" CHECK (cardinality("auto_tags") <= 5 AND cardinality("maker_tags") <= 5),
  ADD CONSTRAINT "discover_items_second_auto_id_fkey" FOREIGN KEY ("second_auto_id") REFERENCES "discover_shelves"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "discover_items_maker_second_id_fkey" FOREIGN KEY ("maker_second_id") REFERENCES "discover_shelves"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

RESET lock_timeout;

-- Games and Other are there already. A category somebody added by hand under one of these names is left as it is.
INSERT INTO "discover_shelves" ("id", "slug", "label_en", "label_ar", "aliases", "order", "artifacts_only", "updated_at") VALUES
  (gen_random_uuid()::text, 'learning', 'Learning', 'تعلّم', ARRAY[]::TEXT[], 1, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'productivity', 'Productivity', 'الإنتاجية', ARRAY[]::TEXT[], 2, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'tools', 'Tools', 'أدوات', ARRAY[]::TEXT[], 3, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'business', 'Business', 'أعمال', ARRAY[]::TEXT[], 4, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'money', 'Money', 'المال', ARRAY[]::TEXT[], 5, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'data', 'Data & dashboards', 'بيانات ولوحات', ARRAY[]::TEXT[], 6, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'developer', 'Developer tools', 'أدوات المطورين', ARRAY[]::TEXT[], 7, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'art-design', 'Art & design', 'فن وتصميم', ARRAY[]::TEXT[], 8, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'music-audio', 'Music & audio', 'موسيقى وصوت', ARRAY[]::TEXT[], 9, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'photo-video', 'Photo & video', 'صور وفيديو', ARRAY[]::TEXT[], 10, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'stories-writing', 'Stories & writing', 'قصص وكتابة', ARRAY[]::TEXT[], 11, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'websites', 'Websites & portfolios', 'مواقع ومعارض أعمال', ARRAY[]::TEXT[], 12, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'health', 'Health & fitness', 'صحة ولياقة', ARRAY[]::TEXT[], 13, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'food', 'Food & drink', 'طعام وشراب', ARRAY[]::TEXT[], 14, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'travel', 'Travel & places', 'سفر وأماكن', ARRAY[]::TEXT[], 15, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'events', 'Events & community', 'فعاليات ومجتمع', ARRAY[]::TEXT[], 16, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'science', 'Science', 'علوم', ARRAY[]::TEXT[], 17, false, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'entertainment', 'Entertainment', 'ترفيه', ARRAY[]::TEXT[], 18, false, (now() AT TIME ZONE 'UTC'))
ON CONFLICT ("slug") DO NOTHING;

-- Other is the last one listed
UPDATE "discover_shelves" SET "order" = 100 WHERE "slug" = 'other' AND "order" = 1;

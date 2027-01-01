-- "Go over our chats at night" (universe-ux #135): the short notes a run left for the owner, shown on the Brick's page
ALTER TABLE "brick_item_runs" ADD COLUMN "notes" JSONB;

-- ...and the night itself is one more kind of item, run by the same runner as goals and tasks
ALTER TABLE "brick_items" DROP CONSTRAINT "brick_items_kind_check";
ALTER TABLE "brick_items" ADD CONSTRAINT "brick_items_kind_check" CHECK ("kind" IN ('reminder', 'schedule', 'watch', 'goal', 'dream'));

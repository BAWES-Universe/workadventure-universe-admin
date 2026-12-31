-- Who a shared page credits: its owner's name, with the Brick's, on the page the link opens and on its link preview.
-- NULL means its owner has not been offered the choice, and the link shows no name: that is every page that exists, the
-- links already public among them. The game sends the choice (on) when its owner first shares a page by link from a
-- window that has the switch, so no name appears where the owner could not see it, whichever service is released first.
-- A nullable column with no default rewrites no rows.
SET lock_timeout = '5s';

ALTER TABLE "artifacts" ADD COLUMN "name_on_link" BOOLEAN;

RESET lock_timeout;

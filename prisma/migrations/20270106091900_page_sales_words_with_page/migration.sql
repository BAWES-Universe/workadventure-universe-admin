-- What a buyer wrote for a seller goes with the page (item 46). Held by the database, so it also holds when a server that knows nothing of
-- these columns removes the page: two versions answering during a deploy, or after going back to the earlier one.
SET lock_timeout = '5s';

CREATE FUNCTION "page_sales_forget_words"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "app_page_orders" SET "note" = NULL, "contact" = NULL, "buyer_name" = NULL
    WHERE "artifact_id" = OLD."id" AND ("note" IS NOT NULL OR "contact" IS NOT NULL OR "buyer_name" IS NOT NULL);
  RETURN OLD;
END;
$$;
CREATE TRIGGER "page_sales_delete_artifact_words" AFTER DELETE ON "artifacts"
  FOR EACH ROW EXECUTE FUNCTION "page_sales_forget_words"();

-- For a database where a page went before this was here
UPDATE "app_page_orders" AS o SET "note" = NULL, "contact" = NULL, "buyer_name" = NULL
  WHERE (o."note" IS NOT NULL OR o."contact" IS NOT NULL OR o."buyer_name" IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM "artifacts" AS a WHERE a."id" = o."artifact_id");

RESET lock_timeout;

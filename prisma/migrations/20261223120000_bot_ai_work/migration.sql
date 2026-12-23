-- Which model a Brick thinks with and how hard, for each kind of work (chat, checks, pages and files, computer jobs).
-- Null (every Brick today) means one model for everything, at the model's own level.
ALTER TABLE "bots" ADD COLUMN "ai_work" JSONB;

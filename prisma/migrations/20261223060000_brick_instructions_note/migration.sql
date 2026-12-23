-- A Brick a team shares: the others in it are told when someone changes what it is told to do. Three new empty columns.

-- AlterTable
ALTER TABLE "bots" ADD COLUMN "instructions_changed_at" TIMESTAMP(3),
ADD COLUMN "instructions_changed_by_id" TEXT;

-- AlterTable
ALTER TABLE "brick_members" ADD COLUMN "instructions_told_at" TIMESTAMP(3);

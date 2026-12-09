import { prisma } from '@/lib/db';

/**
 * A Brick's refusals are over: a reply worked, or its owner changed its model or its key (the old run says nothing about the new
 * choice), or the Brick is deleted. Takes just that Brick out, from every key, in one statement (`db` is the transaction a delete runs in).
 */
export async function clearBrickRefusals(botId: string, db: Pick<typeof prisma, '$executeRaw'> = prisma): Promise<void> {
  await db.$executeRaw`UPDATE "bots_ai_providers" SET "refused_bricks" = "refused_bricks" - ${botId}::text WHERE jsonb_exists("refused_bricks", ${botId})`;
}

/**
 * The same for several Bricks at once (a key's model changed and its Bricks moved with it): one statement. `onlyKey` touches that key's row
 * alone (the move's transaction already holds that row, so it takes no other lock and two edits on two keys cannot wait on each other);
 * `exceptKey` is the opposite, every key but that one (the stale runs on other keys, after the move has already cleared its own row); with
 * neither, every key. `db` is the transaction the move runs in, so a Brick never sits on its new model with the run it had on the old one.
 */
export async function clearBricksRefusals(botIds: string[], db: Pick<typeof prisma, '$executeRaw'> = prisma, scope: { onlyKey?: string; exceptKey?: string } = {}): Promise<void> {
  if (botIds.length === 0) return;
  if (scope.onlyKey) {
    await db.$executeRaw`UPDATE "bots_ai_providers" SET "refused_bricks" = "refused_bricks" - ${botIds}::text[] WHERE "provider_id" = ${scope.onlyKey} AND jsonb_exists_any("refused_bricks", ${botIds}::text[])`;
    return;
  }
  if (scope.exceptKey) {
    await db.$executeRaw`UPDATE "bots_ai_providers" SET "refused_bricks" = "refused_bricks" - ${botIds}::text[] WHERE "provider_id" <> ${scope.exceptKey} AND jsonb_exists_any("refused_bricks", ${botIds}::text[])`;
    return;
  }
  await db.$executeRaw`UPDATE "bots_ai_providers" SET "refused_bricks" = "refused_bricks" - ${botIds}::text[] WHERE jsonb_exists_any("refused_bricks", ${botIds}::text[])`;
}

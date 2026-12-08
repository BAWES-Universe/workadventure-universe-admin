import { prisma } from '@/lib/db';

/**
 * A Brick's refusals are over: a reply worked, or its owner changed its model or its key (the old run says nothing about the new
 * choice), or the Brick is deleted. Takes just that Brick out, from every key, in one statement (`db` is the transaction a delete runs in).
 */
export async function clearBrickRefusals(botId: string, db: Pick<typeof prisma, '$executeRaw'> = prisma): Promise<void> {
  await db.$executeRaw`UPDATE "bots_ai_providers" SET "refused_bricks" = "refused_bricks" - ${botId}::text WHERE jsonb_exists("refused_bricks", ${botId})`;
}

/**
 * The same for several Bricks at once (a key's model changed and its Bricks moved with it): one statement. With `onlyKey` it touches that
 * key's row alone (the move's transaction already holds that row, so it takes no other lock and two edits on two keys cannot wait on each
 * other); without it, every key. `db` is the transaction the move runs in, so a Brick never sits on its new model with the run it had on the old one.
 */
export async function clearBricksRefusals(botIds: string[], db: Pick<typeof prisma, '$executeRaw'> = prisma, onlyKey?: string): Promise<void> {
  if (botIds.length === 0) return;
  if (onlyKey) {
    await db.$executeRaw`UPDATE "bots_ai_providers" SET "refused_bricks" = "refused_bricks" - ${botIds}::text[] WHERE "provider_id" = ${onlyKey} AND jsonb_exists_any("refused_bricks", ${botIds}::text[])`;
    return;
  }
  await db.$executeRaw`UPDATE "bots_ai_providers" SET "refused_bricks" = "refused_bricks" - ${botIds}::text[] WHERE jsonb_exists_any("refused_bricks", ${botIds}::text[])`;
}

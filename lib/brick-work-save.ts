import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { readWork, withChoice, type WorkChoice, type WorkKind } from '@/lib/brick-work';

/**
 * Saves one kind's model and level on the key the choice was checked against (`ref`). The bot's row is held while what is
 * saved is read and written, so two saves never drop each other's kind, and a bot that moved meanwhile is left as it is.
 */
export async function saveWorkChoice(botId: string, ref: string, kind: WorkKind, choice: WorkChoice): Promise<'saved' | 'moved' | 'gone'> {
  return prisma.$transaction(async (tx) => {
    const [bot] = await tx.$queryRaw<{ ai_work: unknown; ai_provider_ref: string | null }[]>(Prisma.sql`SELECT "ai_work", "ai_provider_ref" FROM "bots" WHERE "id" = ${botId} AND "deleted_at" IS NULL FOR UPDATE`);
    if (!bot) return 'gone';
    if (bot.ai_provider_ref !== ref) return 'moved';
    const kinds = withChoice(readWork(bot.ai_work, ref), kind, choice);
    await tx.bot.update({ where: { id: botId }, data: { aiWork: Object.keys(kinds).length > 0 ? ({ ref, kinds } as unknown as Prisma.InputJsonValue) : Prisma.DbNull } });
    return 'saved';
  });
}

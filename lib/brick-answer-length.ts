/**
 * A person tells their Brick, in their own chat with it, how much to say, and can take that back with "Undo". Only the
 * owner of the Brick: for anyone else, and for a room bot, the answer is the same as for a Brick that does not exist.
 */
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { ownerAskingThrough } from '@/lib/brick-make';
import {
  answerLengthSchema,
  answerSettingOf,
  answerSettingSchema,
  answerTopicNameSchema,
  changeAnswerSetting,
  sameAnswerSetting,
  undoAnswerSetting,
  withAnswerSetting,
  type AnswerSetting,
} from '@/lib/bot-answer-length';

export const chatAnswerLengthSchema = z.union([
  z
    .object({
      userId: z.string().trim().min(1).max(255),
      set: z
        .object({ length: answerLengthSchema, topic: answerTopicNameSchema.optional() })
        .strict(),
    })
    .strict(),
  z
    .object({
      userId: z.string().trim().min(1).max(255),
      /** What the change made (`from`), and what was there before it (`to`): put back only while `from` still holds. */
      undo: z.object({ from: answerSettingSchema, to: answerSettingSchema }).strict(),
    })
    .strict(),
]);

export type ChatAnswerLength =
  | { before: AnswerSetting; after: AnswerSetting }
  | { state: 'undone' | 'changed' };

export async function changeAnswerLengthFromChat(
  brickId: string,
  input: z.infer<typeof chatAnswerLengthSchema>
): Promise<ChatAnswerLength | null> {
  const ownerId = await ownerAskingThrough(brickId, input.userId);
  if (!ownerId) return null;
  return prisma.$transaction(async (tx) => {
    // The Brick's row is held while it is read and written, so a save from its page at the same moment is not lost
    const held = await tx.$queryRaw<{ behavior_config: unknown }[]>(
      Prisma.sql`SELECT "behavior_config" FROM "bots" WHERE "id" = ${brickId} AND "owner_id" = ${ownerId} AND "deleted_at" IS NULL AND "room_id" IS NULL FOR UPDATE`
    );
    if (held.length === 0) return null;
    const before = answerSettingOf(held[0].behavior_config);
    let after: AnswerSetting;
    if ('set' in input) after = changeAnswerSetting(before, input.set);
    else {
      const undone = undoAnswerSetting(before, input.undo.from, input.undo.to);
      if (undone.state === 'changed') return { state: 'changed' as const };
      after = undone.after;
    }
    if (!sameAnswerSetting(before, after)) {
      await tx.bot.update({
        where: { id: brickId },
        data: {
          behaviorConfig: withAnswerSetting(held[0].behavior_config, after) as Prisma.InputJsonValue,
          updatedById: ownerId,
        },
      });
    }
    return 'set' in input ? { before, after } : { state: 'undone' as const };
  });
}

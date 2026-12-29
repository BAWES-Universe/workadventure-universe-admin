/**
 * A person tells their Brick, in their own chat with it, how much to say, and can take that back with "Undo". Only the
 * owner of the Brick: for anyone else, and for a room bot, the answer is the same as for a Brick that does not exist.
 */
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { ownerAskingThrough } from '@/lib/brick-make';
import {
  answerLengthSchema,
  answerPartsChanged,
  answerSettingOf,
  answerSettingSchema,
  answerStampsOf,
  answerTopicNameSchema,
  changeAnswerSetting,
  answerReceiptOf,
  withAnswerReceipt,
  sameAnswerSetting,
  undoAnswerSetting,
  withAnswerSetting,
  withAnswerStamps,
  type AnswerReceipt,
  type AnswerSetting,
} from '@/lib/bot-answer-length';

export const chatAnswerLengthSchema = z.union([
  z
    .object({
      userId: z.string().trim().min(1).max(255),
      set: z
        .object({ length: answerLengthSchema, topic: answerTopicNameSchema.optional() })
        .strict(),
      /** The caller's own name for this save, to ask for its receipt by when the answer is lost. */
      ref: z.string().min(1).max(64).optional(),
    })
    .strict(),
  z.object({ userId: z.string().trim().min(1).max(255), receiptOf: z.string().min(1).max(64) }).strict(),
  z
    .object({
      userId: z.string().trim().min(1).max(255),
      /** What the change made (`from`), what was there before it (`to`) and which change it was: put back only while it still holds. */
      undo: z.object({ from: answerSettingSchema, to: answerSettingSchema, change: z.string().min(1).max(64).optional() }).strict(),
    })
    .strict(),
]);

export type ChatAnswerLength =
  | { before: AnswerSetting; after: AnswerSetting; change?: string }
  | { receipt: Omit<AnswerReceipt, 'ref' | 'at'> | null }
  | { state: 'undone' | 'changed' };

const receiptAnswer = ({ length, topic, before, after, change }: AnswerReceipt) => ({ length, ...(topic ? { topic } : {}), before, after, ...(change ? { change } : {}) });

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
    // What one save did, asked for again (its answer was lost, or the server that asked stopped): nothing is written.
    // Read under the same hold, so a save still under way is waited for
    if ('receiptOf' in input) {
      const found = answerReceiptOf(held[0].behavior_config, input.receiptOf);
      return { receipt: found ? receiptAnswer(found) : null };
    }
    // The same save sent twice writes once, and both get the same answer
    const saved = 'set' in input && input.ref ? answerReceiptOf(held[0].behavior_config, input.ref) : undefined;
    if (saved) return { before: saved.before, after: saved.after, ...(saved.change ? { change: saved.change } : {}) };
    let after: AnswerSetting;
    if ('set' in input) after = changeAnswerSetting(before, input.set);
    else {
      const undone = undoAnswerSetting(before, input.undo.from, input.undo.to);
      if (undone.state === 'changed') return { state: 'changed' as const };
      after = undone.after;
    }
    const parts = answerPartsChanged(before, after);
    if ('undo' in input && input.undo.change) {
      // The same words may have been set again since, by another card or on the page: only the change this card is about is taken back
      const stamps = answerStampsOf(held[0].behavior_config);
      if (parts.some((part) => stamps.get(part) !== input.undo.change)) return { state: 'changed' as const };
    }
    // A change from a chat is named by its card; taking one back leaves the parts nobody's, so no older card matches them.
    // Asking again for what is already so is still the newest wish about that part, so an older card cannot take it back
    const stamp = 'set' in input ? randomUUID() : undefined;
    const written = 'set' in input ? [...new Set([...parts, input.set.topic?.toLowerCase() ?? ''])] : parts;
    if ('set' in input || !sameAnswerSetting(before, after)) {
      let config = withAnswerStamps(withAnswerSetting(held[0].behavior_config, after), written, stamp);
      // Kept with the change itself, so there is never one without the other. A save that changed nothing has no card
      if ('set' in input && input.ref && parts.length) {
        const { length, topic } = input.set;
        config = withAnswerReceipt(config, { ref: input.ref, length, ...(topic ? { topic } : {}), before, after, change: stamp, at: Date.now() });
      }
      await tx.bot.update({ where: { id: brickId }, data: { behaviorConfig: config as Prisma.InputJsonValue, updatedById: ownerId } });
    }
    return 'set' in input ? { before, after, ...(parts.length ? { change: stamp } : {}) } : { state: 'undone' as const };
  });
}

import { INSTRUCTIONS_MAX } from '@/lib/brick';
import { instructionsChange, instructionsTooLong } from '@/lib/brick-members';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { BRICK_LOOKS, ownerAskingThrough } from '@/lib/brick-make';

/**
 * A person asks their Brick, in their own chat with it, to change itself: its name, its look or its personality (what it is told
 * to be like). Only the Brick that is asked changes, only for its owner, and nothing else about it: not what it runs on, where it
 * lives, whether it is on or what Apps it may use. The answer says what each changed part was before and is now, so the chat can
 * show it and offer Undo (which is the owner's own save on the Bricks page, PATCH /api/bricks/:id).
 */

/** The same limit as on the Brick's page (`instructionsTooLong`): words already longer than it are kept, never grown. */
export const PERSONALITY_MAX = INSTRUCTIONS_MAX;

export const selfChangeSchema = z
  .object({
    /** The person asking (their game uuid or email). */
    userId: z.string().trim().min(1, 'userId is required'),
    name: z.string().trim().min(1, 'name cannot be empty').max(100, 'name must be at most 100 characters').optional(),
    characterTextureId: z.enum(BRICK_LOOKS as unknown as [string, ...string[]]).optional(),
    /** `add` puts the words under what is there; `replace` rewrites it all. */
    personality: z
      .object({ mode: z.enum(['add', 'replace']), text: z.string().trim().min(1, 'text cannot be empty').max(PERSONALITY_MAX, `text must be at most ${PERSONALITY_MAX} characters`) })
      .strict()
      .optional(),
  })
  .strict()
  .refine((change) => change.name !== undefined || change.characterTextureId !== undefined || change.personality !== undefined, { message: 'Say what to change' });

type Part = { before: string | null; after: string | null };
export type SelfChanged = { name?: Part; characterTextureId?: Part; chatInstructions?: Part };
export type SelfChangeAnswer = { ok: true; changed: SelfChanged } | { ok: false; status: 400 | 404; error: string };

const NOT_THERE = { ok: false, status: 404, error: 'Brick not found' } as const;

export async function changeItself(brickId: string, input: z.infer<typeof selfChangeSchema>): Promise<SelfChangeAnswer> {
  const { userId, name, characterTextureId, personality } = input;
  const ownerId = await ownerAskingThrough(brickId, userId);
  if (!ownerId) return NOT_THERE;
  return prisma.$transaction(async (tx) => {
    // The Brick's row is held while it is read and written, so what is answered as "before" is what this save replaced, and a
    // Brick deleted or handed on a moment ago is left as it is
    const [held] = await tx.$queryRaw<{ name: string; character_texture_id: string | null; chat_instructions: string | null }[]>(
      Prisma.sql`SELECT "name", "character_texture_id", "chat_instructions" FROM "bots" WHERE "id" = ${brickId} AND "owner_id" = ${ownerId} AND "deleted_at" IS NULL AND "room_id" IS NULL FOR UPDATE`,
    );
    if (!held) return NOT_THERE;
    const changed: SelfChanged = {};
    if (name !== undefined && name !== held.name) changed.name = { before: held.name, after: name };
    // `before` null is a look never set. The chat's Undo saves the default look for it, which is what such a Brick wears
    if (characterTextureId !== undefined && characterTextureId !== held.character_texture_id) {
      changed.characterTextureId = { before: held.character_texture_id, after: characterTextureId };
    }
    if (personality) {
      const there = held.chat_instructions?.trim() ?? '';
      const next = personality.mode === 'add' && there ? `${there}\n\n${personality.text}` : personality.text;
      // Words already over the limit could not be saved back, so Undo would fail: they are never replaced by asking, only
      // on the Brick's page, where the owner sees all of them before saving
      if (instructionsTooLong(held.chat_instructions, next)) {
        return { ok: false, status: 400, error: 'Its personality is longer than can be saved today, so the old words could not be put back. Nothing was changed. It has to be shortened on the Brick’s page.' } as const;
      }
      if (instructionsTooLong(next, held.chat_instructions) && next.length > there.length) {
        return { ok: false, status: 400, error: 'Its personality is full. Rewrite it shorter instead of adding to it.' } as const;
      }
      if (next !== there) changed.chatInstructions = { before: held.chat_instructions, after: next };
    }
    if (Object.keys(changed).length > 0) {
      await tx.bot.update({
        where: { id: brickId },
        data: {
          ...(changed.name ? { name: changed.name.after! } : {}),
          ...(changed.characterTextureId ? { characterTextureId: changed.characterTextureId.after } : {}),
          ...(changed.chatInstructions ? { chatInstructions: changed.chatInstructions.after } : {}),
          // Others who run a shared Brick are told, as for a change made on its page
          ...(changed.chatInstructions ? instructionsChange(changed.chatInstructions.after, held.chat_instructions, ownerId) : {}),
          updatedById: ownerId,
        },
      });
    }
    return { ok: true, changed } as const;
  });
}

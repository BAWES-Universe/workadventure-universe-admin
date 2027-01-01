import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { DEFAULT_BRICK_LOOK } from '@/lib/brick-default';
import { INSTRUCTIONS_MAX, instructionsChange, instructionsTooLong } from '@/lib/brick-members';
import { prisma } from '@/lib/db';
import { BRICK_LOOKS, ownerAskingThrough } from '@/lib/brick-make';

/**
 * A person asks their Brick, in their own chat with it, to change itself: its name, its look or its personality (what it is told
 * to be like). Only the Brick that is asked changes, only for its owner, and nothing else about it: not what it runs on, where it
 * lives, whether it is on or what Apps it may use. The answer says what each changed part was before and is now, so the chat can
 * show it and offer Undo (which is the owner's own save on the Bricks page, PATCH /api/bricks/:id).
 */

/** The fields a card can put back. The service and the owner's Undo check the same values while the row is locked. */
export const expectedBrickSchema = z.object({
  name: z.string().optional(),
  characterTextureId: z.string().nullish(),
  chatInstructions: z.string().nullish(),
}).strict();

type Expected = z.infer<typeof expectedBrickSchema>;
type Held = { name: string; character_texture_id: string | null; chat_instructions: string | null };

export function coversEdit(expected: Expected, edit: Expected): boolean {
  return (edit.name === undefined || expected.name !== undefined)
    && (edit.characterTextureId === undefined || expected.characterTextureId !== undefined)
    && (edit.chatInstructions === undefined || expected.chatInstructions !== undefined);
}

export function matchesBrick(expected: Expected, held: Held): boolean {
  return (expected.name === undefined || expected.name === held.name)
    && (expected.characterTextureId === undefined || (expected.characterTextureId ?? DEFAULT_BRICK_LOOK) === (held.character_texture_id ?? DEFAULT_BRICK_LOOK))
    && (expected.chatInstructions === undefined || (expected.chatInstructions ?? '') === (held.chat_instructions ?? ''));
}

/** Only what the owner's chat needs to check whether a change and its Undo can be shown. */
export async function readSelf(brickId: string, userId: string) {
  const ownerId = await ownerAskingThrough(brickId, userId);
  if (!ownerId) return null;
  return prisma.bot.findFirst({
    where: { id: brickId, ownerId, roomId: null, deletedAt: null },
    select: { name: true, characterTextureId: true, chatInstructions: true },
  });
}

// Undo uses the owner's regular settings save, including its checks on old names and custom looks.
export const brickNameSchema = z.string().trim().min(1, 'name cannot be empty').max(100, 'name must be at most 100 characters');
export const brickLookSchema = z.string().trim().min(1).max(100, 'characterTextureId must be at most 100 characters');

function canRestore(schema: z.ZodString, value: string): boolean {
  const parsed = schema.safeParse(value);
  return parsed.success && parsed.data === value;
}

export const selfChangeSchema = z
  .object({
    /** The person asking (their game uuid or email). */
    userId: z.string().trim().min(1, 'userId is required'),
    expected: expectedBrickSchema,
    name: brickNameSchema.optional(),
    characterTextureId: z.enum(BRICK_LOOKS as unknown as [string, ...string[]]).optional(),
    /** `add` puts the words under what is there; `replace` rewrites it all. */
    personality: z
      .object({ mode: z.enum(['add', 'replace']), text: z.string().trim().min(1, 'text cannot be empty').max(INSTRUCTIONS_MAX, `text must be at most ${INSTRUCTIONS_MAX} characters`) })
      .strict()
      .optional(),
  })
  .strict()
  .refine((change) => coversEdit(change.expected, { ...change, chatInstructions: change.personality?.text }), { message: 'Invalid input data' })
  .refine((change) => change.name !== undefined || change.characterTextureId !== undefined || change.personality !== undefined, { message: 'Say what to change' });

type Part = { before: string | null; after: string | null };
export type SelfChanged = { name?: Part; characterTextureId?: Part; chatInstructions?: Part };
export type SelfChangeAnswer = { ok: true; changed: SelfChanged } | { ok: false; status: 400 | 404 | 409; error: string };

const NOT_THERE = { ok: false, status: 404, error: 'Brick not found' } as const;

export async function changeItself(brickId: string, input: z.infer<typeof selfChangeSchema>): Promise<SelfChangeAnswer> {
  const { userId, name, characterTextureId, personality } = input;
  const ownerId = await ownerAskingThrough(brickId, userId);
  if (!ownerId) return NOT_THERE;
  return prisma.$transaction(async (tx) => {
    // The Brick's row is held while it is read and written, so what is answered as "before" is what this save replaced, and a
    // Brick deleted or handed on a moment ago is left as it is
    const [held] = await tx.$queryRaw<Held[]>(
      Prisma.sql`SELECT "name", "character_texture_id", "chat_instructions" FROM "bots" WHERE "id" = ${brickId} AND "owner_id" = ${ownerId} AND "deleted_at" IS NULL AND "room_id" IS NULL FOR UPDATE`,
    );
    if (!held) return NOT_THERE;
    if (!matchesBrick(input.expected, held)) {
      return { ok: false, status: 409, error: 'This Brick changed while it was saved. Open it again.' } as const;
    }
    const changed: SelfChanged = {};
    if (name !== undefined && name !== held.name) changed.name = { before: held.name, after: name };
    // `before` null is a look never set. The chat's Undo saves the default look for it, which is what such a Brick wears
    if (characterTextureId !== undefined && characterTextureId !== (held.character_texture_id ?? DEFAULT_BRICK_LOOK)) {
      changed.characterTextureId = { before: held.character_texture_id, after: characterTextureId };
    }
    if (personality) {
      const there = held.chat_instructions?.trim() ?? '';
      const next = personality.mode === 'add' && there ? `${there}\n\n${personality.text}` : personality.text;
      // A legacy value longer than today's limit cannot be restored by the owner's Undo.
      if (instructionsTooLong(next, held.chat_instructions) || instructionsTooLong(held.chat_instructions, next)) {
        return { ok: false, status: 400, error: `Instructions can be at most ${INSTRUCTIONS_MAX.toLocaleString('en-US')} characters` } as const;
      }
      if (next !== there) changed.chatInstructions = { before: held.chat_instructions, after: next };
    }
    if ((changed.name && !canRestore(brickNameSchema, held.name))
      || (changed.characterTextureId && !canRestore(brickLookSchema, held.character_texture_id ?? DEFAULT_BRICK_LOOK))
      || (changed.chatInstructions && (held.chat_instructions ?? '') !== (held.chat_instructions ?? '').trim())) {
      return { ok: false, status: 400, error: 'Invalid input data' } as const;
    }
    if (Object.keys(changed).length > 0) {
      await tx.bot.update({
        where: { id: brickId },
        data: {
          ...(changed.name ? { name: changed.name.after! } : {}),
          ...(changed.characterTextureId ? { characterTextureId: changed.characterTextureId.after } : {}),
          ...(changed.chatInstructions ? { chatInstructions: changed.chatInstructions.after } : {}),
          ...instructionsChange(changed.chatInstructions?.after, held.chat_instructions, ownerId),
          updatedById: ownerId,
        },
      });
    }
    return { ok: true, changed } as const;
  });
}

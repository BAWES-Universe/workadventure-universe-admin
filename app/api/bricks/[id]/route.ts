import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { changeSettings, instructionsChange, instructionsTooLong, readSettings, standingOf } from '@/lib/brick-members';
import { bodyOf, peopleRoute } from '@/lib/brick-people-api';
import { DEFAULT_BRICK_LOOK, listBricks } from '@/lib/brick-default';
import { deleteBrick } from '@/lib/brick-delete';
import { ownsBrick } from '@/lib/brick';
import { checkAiProviderRef, checkBotModel, keyVersionOf, type ProbedKey } from '@/lib/ai-provider-ref';
import { checkConfigVision, dropOthersVisionKey } from '@/lib/bot-vision';
import { keepToolCallSetting } from '@/lib/bot-config-helpers';
import { clearBrickRefusals, lockKeysOfRun } from '@/lib/ai-key-refusals';
import { clearBotRunsOnNotices } from '@/lib/notices';
import { corsHeaders } from '@/lib/cors';
import { answerLengthSchema, answerPartsChanged, answerSettingOf, withAnswerStamps } from '@/lib/bot-answer-length';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * How a Brick moves and what it does when it sees someone (the Behavior row on its page): only these keys of a bot's
 * behavior config can be sent, and each is merged into what is saved, so the rest of the config (what Apps and the other
 * parts keep there) is never replaced by a save from this page. `vision` is where its images go (the Mind row);
 * `showToolCalls` is "Show app use" (the Apps screen): whether chat shows which app it used. `answerLength` is how much
 * it says (the Personality row, lib/bot-answer-length.ts); the subjects asked for in chat (`answerTopics`) stay as saved.
 */
const brickBehaviorConfigSchema = z
  .object({
    behaviorType: z.enum(['idle', 'patrol', 'social']),
    moves: z.enum(['stay', 'wander', 'route']),
    goesToPeople: z.boolean(),
    conversationRadius: z.number().min(0).max(10000),
    minTimeBetweenConversations: z.number().min(0).max(86_400_000),
    facing: z.enum(['down', 'left', 'right', 'up']),
    assignedSpace: z.object({ center: z.object({ x: z.number(), y: z.number() }), radius: z.number().min(0).max(100000) }),
    loop: z.boolean(),
    pauseAtWaypoints: z.number().min(0).max(86_400),
    vision: z.unknown(),
    showToolCalls: z.boolean(),
    answerLength: answerLengthSchema,
  })
  .partial()
  .strict();

/**
 * What a Brick's owner can change here (game #1995 onwards): its name, its one line, what it is told to be like, whether it
 * is on, its look (game #2013), what it runs on and its images, how it behaves, and its companion. Nothing else is read from
 * the body, so a save can never move a Brick into a room, hand it to someone else or put it on someone else's key: each of
 * those comes with its own issue and its own rule.
 */
const changeSchema = z
  .object({
    name: z.string().trim().min(1, 'name cannot be empty').max(100, 'name must be at most 100 characters').optional(),
    description: z.string().nullable().optional(),
    chatInstructions: z.string().nullable().optional(),
    enabled: z.boolean().optional(),
    /** Its look: a Brick look or a WOKA the game offers (the same check as when it is made). */
    characterTextureId: z.string().trim().min(1).max(100, 'characterTextureId must be at most 100 characters').optional(),
    /** What it runs on: Universe AI or one of its owner's own keys, and the model on that key (null: the key's own). */
    aiProviderRef: z.string().max(100, 'aiProviderRef must be at most 100 characters').nullable().optional(),
    aiModel: z.string().trim().min(1, 'aiModel cannot be empty').max(255, 'aiModel must be at most 255 characters').nullable().optional(),
    behaviorType: z.enum(['idle', 'patrol', 'social']).optional(),
    behaviorConfig: brickBehaviorConfigSchema.optional(),
    companionTextureId: z.string().trim().min(1).max(100, 'companionTextureId must be at most 100 characters').nullable().optional(),
    /**
     * What the person was shown when they asked for this save (Undo on a "what changed" card): the save is made only while the
     * Brick still is that, so it never puts old values over something changed since. Answers 409 when it is not.
     */
    expected: z.object({ name: z.string().optional(), characterTextureId: z.string().optional(), chatInstructions: z.string().optional() }).strict().optional(),
  })
  .strict();

/**
 * GET /api/bricks/:id
 * What a Brick is like, for someone who runs it: its name, line, what it is told to be like and its look. For anyone else
 * the answer is the same as for a Brick that does not exist.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return peopleRoute(request, async (userId) => ({ brick: await readSettings(id, userId) }));
}

/** Someone who runs a Brick they do not hold changes what the team shares of it; anything else in the body is refused. */
function changeShared(request: NextRequest, id: string) {
  return peopleRoute(request, async (userId) => ({
    brick: await changeSettings(id, userId, await bodyOf(request, changeSchema.pick({ name: true, description: true, chatInstructions: true, characterTextureId: true }).strict())),
  }));
}

/**
 * PATCH /api/bricks/:id
 * A Brick's owner changes it. Someone else who runs it (a shared Brick) can change its name, line, instructions and look,
 * and gets those back (`changeShared`). For anyone else, a super admin included, and for a bot that lives in a
 * room, the answer is the same as for a Brick that does not exist. So is it for a Brick that waits deleted (game #1996):
 * nothing about it changes, its switch least of all, until Undo. Answers with the Brick's card as the Bricks page
 * shows it.
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;

    const brick = await prisma.bot.findUnique({ where: { id }, select: { id: true, roomId: true, ownerId: true, deletedAt: true, createdById: true, aiProviderRef: true, aiModel: true, behaviorConfig: true } });
    if (brick && !ownsBrick(brick, owner.userId) && (await standingOf(id, owner.userId)) === 'runs') return changeShared(request, id);
    if (!brick || !ownsBrick(brick, owner.userId)) return brickJson(request, { error: 'Brick not found' }, 404);

    const parsed = changeSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return brickJson(request, { error: 'Invalid input data', details: parsed.error.issues }, 400);
    const change = parsed.data;


    // What it runs on is the owner's own key or Universe AI, judged by the rules a room bot's are, with its owner in place of a
    // room: no lend, all of the key's models (lib/ai-key-pay.ts)
    const home = { actorId: owner.userId, makerId: brick.createdById, roomId: null, ownerId: owner.userId, botId: id };
    if (change.aiProviderRef) {
      const providerError = await checkAiProviderRef(change.aiProviderRef, brick.aiProviderRef, home);
      if (providerError) return brickJson(request, { error: providerError }, 400);
    }
    const nextRef = change.aiProviderRef !== undefined ? change.aiProviderRef : brick.aiProviderRef;
    // A live check of the model stands on the key row it read: the save below compares that row again at commit
    let probed: ProbedKey | undefined;
    const modelError = await checkBotModel(change.aiModel, { ...home, ref: nextRef ?? null, currentRef: brick.aiProviderRef, currentModel: brick.aiModel }, (key) => { probed = key; });
    if (modelError) return brickJson(request, { error: modelError }, 400);
    const visionError = await checkConfigVision(change.behaviorConfig, { storedConfig: brick.behaviorConfig, ...home, mainRef: nextRef ?? null });
    if (visionError) return brickJson(request, { error: visionError }, 400);

    // The Brick's row is held while it is written, as deleting it does: what is saved in its config is read again under that hold, so
    // a save here never replaces what Apps or another save put there a moment ago, and a Brick deleted (or handed on) a moment ago
    // is left exactly as it is until Undo
    const movesIt = change.aiProviderRef !== undefined || change.aiModel !== undefined;
    const attempt = (lockRef: string | null) => prisma.$transaction(async (tx) => {
      // A key edit takes its key's row and then the Bricks' rows it moves: the keys holding this Brick's run (and the key it runs on) are taken first, in
      // the same order, so a save here and an edit of its key at the same moment never wait on each other. Only a save that can move it needs them
      // A key a model was checked on is taken with them (before the Brick's row, in the same order): a save that moves the Brick onto it compares that key's row at commit, so an edit of that key waits here
      if (movesIt) await (probed ? lockKeysOfRun(id, tx, lockRef, owner.userId, probed.keyId) : lockKeysOfRun(id, tx, lockRef, owner.userId));
      const held = await tx.$queryRaw<{ behavior_config: unknown; ai_provider_ref: string | null; ai_model: string | null; name: string; character_texture_id: string | null; chat_instructions: string | null }[]>(Prisma.sql`SELECT "behavior_config", "ai_provider_ref", "ai_model", "name", "character_texture_id", "chat_instructions" FROM "bots" WHERE "id" = ${id} AND "owner_id" = ${owner.userId} AND "deleted_at" IS NULL AND "room_id" IS NULL FOR UPDATE`);
      if (held.length === 0) return null;
      if (instructionsTooLong(change.chatInstructions, held[0].chat_instructions)) return { tooLong: true as const };
      // A save that says what it expects to replace is compared under the hold: a look never set is the one everyone gets
      const is = change.expected;
      if (is) {
        const same = (expected: string | undefined, now: string | null) => expected === undefined || expected.trim() === (now ?? '').trim();
        if (!same(is.name, held[0].name) || !same(is.characterTextureId, held[0].character_texture_id ?? DEFAULT_BRICK_LOOK) || !same(is.chatInstructions, held[0].chat_instructions)) return { conflict: true as const };
      }
      // A model picked on its own was checked against the key it was on when it was read: when another save moved it since, that model may not be on the key it is on now
      if (change.aiModel !== undefined && change.aiProviderRef === undefined && held[0].ai_provider_ref !== brick.aiProviderRef) return { conflict: true as const };
      // The model was approved by a live check of the key as it was read. The key is read again here, at the commit: when its address, its key or its kind
      // changed meanwhile (an edit in another tab), that approval is for a key that is no longer there, and the owner is asked to try again
      if (probed) {
        const [now] = await tx.$queryRaw<{ endpoint: string | null; api_key_encrypted: string | null; kind: string | null }[]>(Prisma.sql`SELECT "endpoint", "api_key_encrypted", "settings"->>'kind' AS "kind" FROM "bots_ai_providers" WHERE "provider_id" = ${probed.keyId} AND "owner_id" = ${owner.userId}`);
        if (!now || keyVersionOf({ endpoint: now.endpoint, apiKeyEncrypted: now.api_key_encrypted, kind: now.kind }) !== probed.version) return { keyChanged: true as const };
      }
      // Another save moved it between the read the key to take came from and the hold: the key rows taken are the old key's, so this goes round once more with the key it is on now
      if (movesIt && held[0].ai_provider_ref !== lockRef) return { again: held[0].ai_provider_ref };
      // Only the keys sent change; the rest of what is saved there stays
      const current = held[0].behavior_config;
      const storedConfig = current && typeof current === 'object' && !Array.isArray(current) ? (current as Record<string, unknown>) : {};
      let behaviorConfig = change.behaviorConfig ? keepToolCallSetting(storedConfig, { ...storedConfig, ...change.behaviorConfig }) : undefined;
      // How much it says, picked here, is no card's change: an older card's Undo is told it was changed since
      if (behaviorConfig && change.behaviorConfig?.answerLength) behaviorConfig = withAnswerStamps(behaviorConfig, answerPartsChanged(answerSettingOf(storedConfig), answerSettingOf(behaviorConfig)));
      // Where it runs now, as held (the Brick's row is held, so no other save changes it meanwhile): everything below that depends on the key it was on
      // is decided from this, not from what was read before the hold
      const heldRef = held[0].ai_provider_ref;
      const newRef = change.aiProviderRef !== undefined ? change.aiProviderRef : heldRef;
      // Moving it to another key moves its images off a key that is not its owner's
      if (newRef !== heldRef) {
        const withoutVision = await dropOthersVisionKey(behaviorConfig ?? storedConfig, owner.userId, tx);
        if (withoutVision) behaviorConfig = withoutVision;
      }
      // What it runs on, as held now (the Brick's row is held, so no other save changes it meanwhile): this is what the save is compared with, not what was read before
      // the hold. A save that moves it, or sends a model, starts its run of refused replies clean IN this save: one that cannot be cleared is not saved at all, so a
      // retry still sees the old choice and clears it again, and the new choice is never shown with the old one's run. Its choice's number goes up too
      const assignmentChanged = newRef !== heldRef || (change.aiModel !== undefined && change.aiModel !== held[0].ai_model);
      await tx.bot.update({
        where: { id },
        data: {
          ...(assignmentChanged ? { aiAssignmentRev: { increment: 1 } } : {}),
          ...(change.name !== undefined ? { name: change.name } : {}),
          ...(change.description !== undefined ? { description: change.description?.trim() || null } : {}),
          ...(change.chatInstructions !== undefined ? { chatInstructions: change.chatInstructions?.trim() || null } : {}),
          ...instructionsChange(change.chatInstructions, held[0].chat_instructions, owner.userId),
          ...(change.enabled !== undefined ? { enabled: change.enabled } : {}),
          ...(change.characterTextureId !== undefined ? { characterTextureId: change.characterTextureId } : {}),
          ...(change.aiProviderRef !== undefined ? { aiProviderRef: change.aiProviderRef } : {}),
          // A model belongs to one key: a Brick moved to another key without a model picked starts on that key's own
          ...(change.aiModel !== undefined ? { aiModel: change.aiModel } : newRef !== heldRef ? { aiModel: null } : {}),
          ...(change.behaviorType !== undefined ? { behaviorType: change.behaviorType } : {}),
          ...(behaviorConfig !== undefined ? { behaviorConfig: behaviorConfig as Prisma.InputJsonValue } : {}),
          ...(change.companionTextureId !== undefined ? { companionTextureId: change.companionTextureId } : {}),
          updatedById: owner.userId,
        },
      });
      if (assignmentChanged) await clearBrickRefusals(id, tx);
      return { assignmentChanged };
    });
    // The key to take comes from a read made before the hold: when that was out of date, or the database ended this one as the loser of a deadlock (40P01),
    // it goes round once more (the second time with the key the Brick is on by then), never more
    const lost = (error: unknown) => /40P01|deadlock detected/i.test(JSON.stringify((error as { meta?: unknown })?.meta ?? '') + String((error as { message?: unknown })?.message ?? ''));
    let saved = await attempt(brick.aiProviderRef).catch(async (error: unknown) => {
      if (!movesIt || !lost(error)) throw error;
      return attempt((await prisma.bot.findUnique({ where: { id }, select: { aiProviderRef: true } }))?.aiProviderRef ?? brick.aiProviderRef);
    });
    // The same words as for a Brick that changed meanwhile: the owner opens it again and picks again
    const changedWords = 'This Brick changed while it was saved. Open it again.';
    if (saved && ('conflict' in saved || 'keyChanged' in saved)) return brickJson(request, { error: changedWords }, 409);
    if (saved && 'again' in saved) saved = await attempt(saved.again ?? null);
    if (saved && 'tooLong' in saved) return brickJson(request, { error: 'Instructions can be at most 4,000 characters' }, 400);
    // The second go can find the same things the first can
    if (saved && ('conflict' in saved || 'keyChanged' in saved)) return brickJson(request, { error: changedWords }, 409);
    if (saved && 'again' in saved) throw new Error('The Brick moved again while it was being saved');
    if (!saved) return brickJson(request, { error: 'Brick not found' }, 404);
    // What it runs on changed: the notices that said where it was are out of date
    if (saved.assignmentChanged) await clearBotRunsOnNotices(id);
    const card = (await listBricks(owner.userId)).find((one) => one.id === id);
    return card ? brickJson(request, { brick: card }) : brickJson(request, { error: 'Brick not found' }, 404);
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'bricks' } });
    console.error('Error changing a Brick:', error);
    return brickJson(request, { error: 'Internal server error' }, 500);
  }
}

/**
 * DELETE /api/bricks/:id
 * A Brick's owner deletes it (game #1996). It stops at once and waits under "Deleted" on their Bricks page until the
 * day in `goneAt`; `POST /api/bricks/:id/undo` gives it back before then. Only its owner: for anyone else, a super
 * admin included, and for a bot that lives in a room, the answer is the same as for a Brick that does not exist.
 * Answers with the waiting Brick. Asked twice, the second answer is the same.
 */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const brick = await deleteBrick(id, owner.userId);
    return brick ? brickJson(request, { brick }) : brickJson(request, { error: 'Brick not found' }, 404);
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'bricks' } });
    console.error('Error deleting a Brick:', error);
    return brickJson(request, { error: 'Internal server error' }, 500);
  }
}

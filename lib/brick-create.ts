import type { Bot, Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { startWithToolCallsOn } from '@/lib/bot-tool-call-default';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';
import { grantKeyAppsToNewBrick } from '@/lib/app-direct/grants';
import type { BrickRow } from '@/lib/brick-default';

/** What a row needs to say who made the Brick: the maker's name, and whether it is still one of this person's Bricks. */
export const MADE_BY_SELECT = { select: { id: true, name: true, ownerId: true, roomId: true, deletedAt: true, goneAt: true } } as const;

/** What a new Brick starts with. Everything else is a bot's usual start. */
export interface NewBrick {
  /** The person the Brick belongs to: whoever makes it. */
  ownerId: string;
  name: string;
  description?: string | null;
  characterTextureId?: string | null;
  chatInstructions?: string | null;
  /** The first line of its chat while nothing is written there (game #1996); none means the game's own hello. */
  hello?: string | null;
  /** The key a New Brick came with (see makeBrickOnce): the same key from the same person is the same Brick. */
  createRequestKey?: string | null;
  /** The saved handover note it starts from: the link only (see Bot.startHandoverId). */
  startHandoverId?: string | null;
  /** The name the keyed request asked for, kept so a retry is checked against it after a rename. */
  createRequestName?: string | null;
  /** The Brick that made this one in its owner's chat with it. Set by makeBrickFromChat only, never from a request. */
  madeByBrickId?: string | null;
}

/**
 * Makes a Brick (game #1992): a bot with an owner and no room. Its owner is the person who made it, so "made by" and
 * "owner" start as the same person, and it runs on Universe AI until its owner puts it on their own key.
 *
 * This is the one place a bot is written without a room, so every Brick starts the same way. The Brick everyone gets
 * (game #1995) is made through it, inside the transaction that claims the account's one row (see brick-default.ts).
 */
export async function createBrick(input: NewBrick, db: Prisma.TransactionClient = prisma): Promise<Bot & { madeByBrick: BrickRow['madeByBrick'] }> {
  // On its own the Brick and its starting access are written together or not at all: a failed grant never leaves a Brick that a retry would
  // make a second time. Inside a caller's transaction the caller's own commit decides.
  if ((db as unknown) === prisma) return prisma.$transaction((tx) => createBrick(input, tx));
  const brick = await db.bot.create({
    data: {
      ownerId: input.ownerId,
      createdById: input.ownerId,
      updatedById: input.ownerId,
      name: input.name,
      description: input.description ?? null,
      characterTextureId: input.characterTextureId ?? null,
      chatInstructions: input.chatInstructions ?? null,
      hello: input.hello ?? null,
      createRequestKey: input.createRequestKey ?? null,
      startHandoverId: input.startHandoverId ?? null,
      createRequestName: input.createRequestKey ? input.name : null,
      behaviorType: 'idle',
      // A new Brick starts with short answers (approved 23 Dec): a setting on its page, and its owner's own instructions still win.
      // A Brick made before the setting existed has none and answers as it did.
      behaviorConfig: startWithToolCallsOn({ answerLength: 'short' }),
      aiProviderRef: UNIVERSE_AI_REF,
      madeByBrickId: input.madeByBrickId ?? null,
    },
    include: { madeByBrick: MADE_BY_SELECT },
  });
  // Every key app its owner has is available to it from the start (game #2044, default access)
  await grantKeyAppsToNewBrick(db, input.ownerId, brick.id);
  return brick;
}

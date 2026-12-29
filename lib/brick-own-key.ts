import { prisma } from '@/lib/db';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';
import { noModelWorks } from '@/lib/ai-key-model-list';

/**
 * Someone a Brick is shared with may answer their own chats with it on an AI key of theirs (Khalid 23 Dec, first
 * release). It is their choice alone; while it stands, nothing of the holder's pays for their replies, and a key that
 * fails does what its owner set for it ("If this is down"), never moving the bill to the holder.
 */

export interface MemberKey {
  keyId: string;
  ownerId: string;
}

export interface MemberKeyChoice {
  /** The key they chose, or null for the usual: their own allowance, or the holder's key where it is lent. */
  chosen: string | null;
  /** The chosen key is not there any more: they are on their own allowance until they pick again. */
  gone: boolean;
  options: { id: string; name: string }[];
}

/** The key this member chose for this Brick, or null, also where the Brick has since been set to a provider of its own. The key itself may since be gone. */
export async function chosenKey(botId: string, userId: string): Promise<MemberKey | null> {
  const row = await prisma.brickMember.findUnique({ where: { botId_userId: { botId, userId } }, select: { aiKeyId: true, bot: { select: { aiProviderRef: true } } } });
  return row?.aiKeyId && takesMyKey(row.bot?.aiProviderRef ?? null) ? { keyId: row.aiKeyId, ownerId: userId } : null;
}

export async function memberKeyChoice(botId: string, userId: string): Promise<MemberKeyChoice> {
  const [mine, keys] = await Promise.all([
    chosenKey(botId, userId),
    prisma.botsAiProvider.findMany({ where: { ownerId: userId }, select: { providerId: true, name: true }, orderBy: [{ createdAt: 'asc' }, { providerId: 'asc' }] }),
  ]);
  return {
    chosen: mine?.keyId ?? null,
    gone: !!mine && !keys.some((key) => key.providerId === mine.keyId),
    options: keys.map((key) => ({ id: key.providerId, name: key.name })),
  };
}

/** Whether a Brick's AI setting is one a teammate's own key can stand in for: Universe AI, or a person's key. A Brick set to a provider of its own stays on it. */
export const takesMyKey = (ref: string | null): boolean => !ref || ref === UNIVERSE_AI_REF || ref.startsWith('key-');

/** Whether a teammate's chosen key can answer them now: not down, and with a model its provider has not refused. */
export const answersNow = (key: { downSince: Date | null; model: string | null; settings: unknown }): boolean => !key.downSince && !noModelWorks({ aiModel: null }, key, null);

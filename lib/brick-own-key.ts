import { prisma } from '@/lib/db';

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

/** The key this member chose for this Brick, or null. The key itself may since be gone. */
export async function chosenKey(botId: string, userId: string): Promise<MemberKey | null> {
  const row = await prisma.brickMember.findUnique({ where: { botId_userId: { botId, userId } }, select: { aiKeyId: true } });
  return row?.aiKeyId ? { keyId: row.aiKeyId, ownerId: userId } : null;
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

/** Whether any Brick answers this person on a key of their own: one they hold, or their choice on a shared one. */
export async function answeredOnOwnKey(userId: string): Promise<boolean> {
  const mine = await prisma.botsAiProvider.findMany({ where: { ownerId: userId }, select: { providerId: true } });
  if (mine.length === 0) return false;
  const ids = mine.map((key) => key.providerId);
  const [held, chosen] = await Promise.all([
    prisma.bot.findFirst({ where: { ownerId: userId, deletedAt: null, aiProviderRef: { in: ids } }, select: { id: true } }),
    prisma.brickMember.findFirst({ where: { userId, state: 'joined', aiKeyId: { in: ids } }, select: { botId: true } }),
  ]);
  return !!held || !!chosen;
}

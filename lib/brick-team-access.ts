import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { activeMembers, BrickPeopleError, heldBrick, standingOf, type BrickPart } from '@/lib/brick-members';

export interface TeamActor {
  userId: string;
  service: boolean;
  roomId?: string;
}

export interface TeamContext extends TeamActor {
  botId: string;
  part: BrickPart;
  holder: boolean;
  runners: string[];
}

export const teamView = ({ botId, part, holder, runners }: TeamContext) => ({ botId, part, holder, runners });

/** Matches the room membership rules, including the holder, who has no BrickMember row. */
export async function teamPart(tx: Prisma.TransactionClient, botId: string, userId: string | null) {
  if (!userId) return null;
  const standing = await standingOf(botId, userId, tx);
  if (standing !== 'holder') return standing;
  const holder = await tx.user.findUnique({ where: { id: userId }, select: { isGuest: true } });
  if (!holder || holder.isGuest) return null;
  const banned = await tx.ban.findFirst({
    where: { userId, worldId: null, universeId: null, isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    select: { id: true },
  });
  return banned ? null : standing;
}

/** Use the same lock as membership changes. A stale tab or a card from yesterday gets no standing of its own. */
export async function inTeam<T>(botId: string, actor: TeamActor, run: (tx: Prisma.TransactionClient, ctx: TeamContext) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    const { ownerId } = await heldBrick(tx, botId);
    const standing = await teamPart(tx, botId, actor.userId);
    if (!standing) throw new BrickPeopleError('not_found');
    const members = await activeMembers(botId, tx);
    if (actor.roomId !== undefined) {
      const chat = await tx.brickTeamChat.findUnique({ where: { botId }, select: { roomId: true } });
      if (chat?.roomId !== actor.roomId || !members.length) throw new BrickPeopleError('not_found');
    }
    const ids = members.filter((member) => member.part === 'runs' && member.userId !== actor.userId).map((member) => member.userId);
    if (actor.userId !== ownerId && (await teamPart(tx, botId, ownerId))) ids.unshift(ownerId);
    const names = await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
    const byId = new Map(names.map(({ id, name }) => [id, name]));
    const runners = ids.flatMap((id) => byId.get(id) || []);
    return run(tx, { ...actor, botId, runners, part: standing === 'uses' ? 'uses' : 'runs', holder: standing === 'holder' });
  });
}

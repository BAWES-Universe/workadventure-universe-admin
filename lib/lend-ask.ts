import { lendAccess } from '@/lib/ai-key-lend';
import { botUniverseId } from '@/lib/app-uses';
import { prisma } from '@/lib/db';
import { plainName, type AskOwner } from '@/lib/map-share-check';
import { findUserByIdentifier } from '@/lib/user-identifier';

/**
 * A grant of a person's App lent to the Brick's universe: paying or deleting for good is the lender's tap alone, so when someone else
 * asks for it, the card goes to the lender, as an App shared with one Brick asks its owner (lib/map-share.ts). Null when this grant is
 * not a lent App; `ask` null when it is one and nobody may be asked (the lend is gone, sending and deleting were not lent, or the one
 * asking is the lender). Nothing is used or counted here: the day's uses count once, when the call runs.
 */
export async function lenderAsk(botId: string, serverId: string, requesterKey: string | undefined): Promise<{ ask: AskOwner | null; policyRevision: number } | null> {
  const row = await prisma.botMcpServer.findFirst({
    where: { id: serverId, botId },
    select: { enabled: true, audience: true, policyRevision: true, connection: { select: { id: true, ownerId: true, universeId: true, mapBotId: true } }, bot: { select: { deletedAt: true, room: { select: { name: true } } } } },
  });
  const connection = row?.connection;
  if (!row || !connection || row.audience || connection.mapBotId || connection.universeId || !row.bot.room) return null;
  const none = { ask: null, policyRevision: row.policyRevision };
  const universeId = await botUniverseId(botId);
  if (!universeId || !row.enabled || row.bot.deletedAt) return none;
  const lend = await prisma.appLend.findUnique({ where: { connectionId_universeId: { connectionId: connection.id, universeId } }, select: { lentById: true, things: true } });
  if (!lend?.lentById || !(await lendAccess(lend.lentById, universeId))) return none;
  if (Array.isArray(lend.things) && !(lend.things as unknown[]).includes('deleteSend')) return none;
  const lender = await prisma.user.findUnique({ where: { id: lend.lentById }, select: { id: true, uuid: true, matrixChatId: true } });
  const asker = requesterKey ? await findUserByIdentifier(requesterKey) : null;
  const signedIn = asker && !asker.isGuest ? asker : null;
  if (!lender || signedIn?.id === lender.id) return none;
  return {
    policyRevision: row.policyRevision,
    ask: {
      ownerUuid: lender.uuid,
      ownerMatrixUserId: lender.matrixChatId,
      // A guest has no account, so the card never names them by anything they typed about themselves
      askerLabel: (plainName(signedIn?.name) || 'Someone').slice(0, 200),
      place: row.bot.room.name,
    },
  };
}

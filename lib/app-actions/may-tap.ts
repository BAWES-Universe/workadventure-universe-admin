import { prisma } from '@/lib/db';
import { findUserByIdentifier } from '@/lib/user-identifier';
import { paysOrDeletes } from '@/lib/app-actions/tap';
import { appSaysOf, TAP_CONNECTION_SELECT, viewOf } from '@/lib/app-actions/tap-facts';
import { settingsOf } from '@/lib/mcp-tool-policy';

// A room Brick has no personal owner. Its own Apps belong to the Universe.
// A signed-in map App, personal grant or loan stays with the person behind it.
export function tapperOf(
  grant: { audience: string | null; roomId: string | null; ownerId: string | null; universeOwnerId: string | null; connection: { universeId: string | null; mapBotId: string | null; connectedById: string | null; ownerId: string | null } | null },
  lend: { lentById: string | null } | null,
): string | null {
  const connection = grant.connection;
  if (!connection) return grant.roomId ? grant.universeOwnerId : grant.ownerId;
  if (connection.universeId) return grant.universeOwnerId;
  if (connection.mapBotId) return connection.connectedById ?? grant.universeOwnerId;
  if (grant.audience || !grant.roomId) return connection.ownerId;
  return lend ? (lend.lentById ?? connection.ownerId) : null;
}

export async function mayTap(botId: string, serverId: string, requesterKey: string | undefined): Promise<boolean> {
  const row = await prisma.botMcpServer.findFirst({
    where: { id: serverId, botId },
    select: { audience: true, connection: true, bot: { select: { roomId: true, createdById: true, ownerId: true, deletedAt: true, room: { select: { world: { select: { universeId: true, universe: { select: { ownerId: true } } } } } } } } },
  });
  if (!row || row.bot.deletedAt) return false;
  const connection = row.connection;
  const universeId = row.bot.room?.world.universeId;
  if (connection?.universeId && connection.universeId !== universeId) return false;
  if (connection?.mapBotId && connection.mapBotId !== botId) return false;
  if (!row.bot.roomId && connection && connection.ownerId !== row.bot.ownerId) return false;
  const lend = connection && !connection.universeId && universeId && !connection.mapBotId && !row.audience
    ? await prisma.appLend.findUnique({ where: { connectionId_universeId: { connectionId: connection.id, universeId } }, select: { lentById: true } })
    : null;
  const tapper = tapperOf({
    audience: row.audience, roomId: row.bot.roomId, ownerId: row.bot.ownerId,
    universeOwnerId: row.bot.room?.world.universe.ownerId ?? null, connection,
  }, lend);
  if (!tapper || !requesterKey) return false;
  const asker = await findUserByIdentifier(requesterKey);
  return !!asker && !asker.isGuest && asker.id === tapper;
}

/** Whether a tool of this grant, named as the App names it, pays or deletes for good. A tool with no row is judged by its name. */
export async function isTapTool(serverId: string, name: string): Promise<boolean> {
  const server = await prisma.botMcpServer.findUnique({
    where: { id: serverId },
    select: {
      lookUpSetting: true,
      makeSetting: true,
      changeSetting: true,
      deleteSendSetting: true,
      appActionsVersion: true,
      connection: { select: TAP_CONNECTION_SELECT },
      tools: { where: { name }, select: { name: true, description: true, heading: true, suggestedHeading: true, suggestionSource: true, setting: true, settingByPerson: true } },
    },
  });
  if (!server) return paysOrDeletes({ name });
  const tool = server.tools[0];
  if (!tool) return paysOrDeletes({ name });
  return viewOf(tool, settingsOf(server), null, (await appSaysOf(prisma, server))(tool)).tap;
}

import { prisma } from '@/lib/db';
import { canManageBotMcpServers } from '@/lib/bot-permissions';
import { findUserByIdentifier } from '@/lib/user-identifier';
import { paysOrDeletes } from '@/lib/app-actions/tap';
import { appSaysOf, TAP_CONNECTION_SELECT, viewOf } from '@/lib/app-actions/tap-facts';
import { settingsOf } from '@/lib/mcp-tool-policy';

/** Who a tap on paying or deleting is held to: whoever may say OK anyway, the Brick's managers, or one person (null: nobody). */
export type Tapper = { kind: 'anyone' } | { kind: 'managers' } | { kind: 'person'; id: string | null };

/**
 * Paying or deleting for good only ever runs on the tap of the person whose account it is (lib/app-actions/tap.ts). Who that is:
 *  - an App lent to a universe: the person who lent it, never whoever is talking to the Brick;
 *  - a person's App on a map Brick (shared, or one added there before shares): its own person;
 *  - no person's account behind it (a universe's own App, a Brick's own server): whoever may say OK today, unchanged;
 *  - a person's own Brick: only its owner can use it at all, which the use check already holds.
 */
export function tapperOf(
  grant: { audience: string | null; roomId: string | null; connection: { universeId: string | null; mapBotId: string | null; connectedById: string | null; ownerId: string | null } | null },
  lend: { lentById: string | null } | null,
): Tapper {
  const connection = grant.connection;
  if (!connection || connection.universeId || (grant.roomId === null && !grant.audience && !connection.mapBotId)) return { kind: 'anyone' };
  if (connection.mapBotId) return connection.connectedById ? { kind: 'person', id: connection.connectedById } : { kind: 'managers' };
  if (grant.audience) return { kind: 'person', id: connection.ownerId };
  return { kind: 'person', id: lend ? (lend.lentById ?? connection.ownerId) : null };
}

export async function mayTap(botId: string, serverId: string, requesterKey: string | undefined): Promise<boolean> {
  const row = await prisma.botMcpServer.findFirst({
    where: { id: serverId, botId },
    select: { audience: true, connection: true, bot: { select: { roomId: true, createdById: true, ownerId: true, deletedAt: true, room: { select: { world: { select: { universeId: true } } } } } } },
  });
  if (!row) return false;
  const connection = row.connection;
  const universeId = row.bot.room?.world.universeId;
  const lend = connection && universeId && !connection.mapBotId && !row.audience
    ? await prisma.appLend.findUnique({ where: { connectionId_universeId: { connectionId: connection.id, universeId } }, select: { lentById: true } })
    : null;
  const tapper = tapperOf({ audience: row.audience, roomId: row.bot.roomId, connection }, lend);
  if (tapper.kind === 'anyone') return true;
  const asker = requesterKey ? await findUserByIdentifier(requesterKey) : null;
  if (!asker || asker.isGuest) return false;
  if (tapper.kind === 'person') return asker.id === tapper.id;
  const user = await prisma.user.findUnique({ where: { id: asker.id }, select: { email: true } });
  return canManageBotMcpServers(asker.id, user?.email ?? null, { id: botId, ...row.bot });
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

/**
 * A map Brick's owner lets it use an App they connected, and says who may (approved 24 Dec 2026, "for map bricks it depends on how i
 * configure it"). The grant is an ordinary `bot_mcp_servers` row on the person's own connection, so the four headings (Ask, Do,
 * Off), the tools, the switch and the meter work as they do for any grant. What is new is `audience`:
 *
 *  - everyone: anyone who can talk to the Brick there (the Brick's own chat rules still decide that)
 *  - roles:    only signed-in people who hold one of the chosen roles of that universe
 *  - onlyMe:   only the person whose App it is
 *
 * The App's owner is always let through, and must still manage the Brick at every use: someone who lost that no longer has their
 * App serving it. "Ask" goes to the owner, never to the person talking.
 */
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { canManageBotMcpServers } from '@/lib/bot-permissions';
import { claimAppSlot, lockBotForApps } from '@/lib/bot-limits';
import { endApprovalsForServers } from '@/lib/bot-actions';
import { BotSettingsError } from '@/lib/bot-access-settings';
import { mapBot, roleIdsOf, sameAppOnBrick, shareRoles, type MapBot } from '@/lib/map-share-check';
import { keepOtherRows } from '@/lib/app-actions/tap-facts';
import { tapSetting, type PayDeleteSetting } from '@/lib/app-actions/tap';

export const AUDIENCES = ['everyone', 'roles', 'onlyMe'] as const;
export type Audience = (typeof AUDIENCES)[number];

const SETTINGS = ['rightAway', 'asksFirst', 'off'] as const;
export type Setting = (typeof SETTINGS)[number];

export const shareSchema = z
  .object({
    audience: z.enum(AUDIENCES),
    roleIds: z.array(z.string().min(1).max(100)).max(50).default([]),
    /** What the Brick does under each heading: Do (rightAway), Ask (asksFirst) or Off. Left out, a new share asks for all four. */
    settings: z
      .object({
        lookUp: z.enum(SETTINGS),
        make: z.enum(SETTINGS),
        change: z.enum(SETTINGS),
        deleteSend: z.enum(SETTINGS),
        /** "Pay or delete for good": Tap (asksFirst) or Never (off). A sheet that shows it names it; an older one does not. */
        payDelete: z.enum(['asksFirst', 'off']).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((body) => body.audience !== 'roles' || body.roleIds.length > 0, { message: 'Choose at least one role', path: ['roleIds'] });
export type ShareInput = z.infer<typeof shareSchema>;

export class ShareError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const NOT_FOUND = () => new ShareError(404, 'Not found');

/** The map Brick, when this person manages its Apps. A Brick they don't manage looks exactly like one that does not exist. */
export async function managedMapBot(botId: string, userId: string): Promise<MapBot> {
  const [bot, user] = await Promise.all([mapBot(botId), prisma.user.findUnique({ where: { id: userId }, select: { email: true } })]);
  if (!bot || !user || !(await canManageBotMcpServers(userId, user.email, bot))) throw NOT_FOUND();
  return bot;
}

export interface SharedAppView {
  serverId: string;
  connectionId: string;
  name: string;
  audience: Audience;
  roleIds: string[];
  settings: { lookUp: Setting; make: Setting; change: Setting; deleteSend: Setting; payDelete: 'asksFirst' | 'off' };
  enabled: boolean;
  /** Whose App it is: the caller's own can be changed; another manager's can only be taken off. */
  mine: boolean;
  ownerName: string | null;
}

/** What the map Brick's Apps screen shows: the shares on it, and the caller's own Apps that can still be added. */
export async function listShares(botId: string, userId: string) {
  const bot = await managedMapBot(botId, userId);
  const [rows, mine, roles] = await Promise.all([
    prisma.botMcpServer.findMany({
      where: { botId, audience: { not: null } },
      orderBy: { createdAt: 'asc' },
      include: { connection: { select: { id: true, name: true, ownerId: true, owner: { select: { name: true } } } } },
    }),
    prisma.appConnection.findMany({ where: { ownerId: userId }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true, source: true, catalogKey: true } }),
    shareRoles(bot.room.world.universeId),
  ]);
  const shares: SharedAppView[] = rows.flatMap((row) =>
    row.connection
      ? [
          {
            serverId: row.id,
            connectionId: row.connection.id,
            name: row.connection.name,
            audience: row.audience as Audience,
            roleIds: roleIdsOf(row.audienceRoles),
            settings: {
              lookUp: row.lookUpSetting as Setting,
              make: row.makeSetting as Setting,
              change: row.changeSetting as Setting,
              deleteSend: row.deleteSendSetting as Setting,
              payDelete: tapSetting(null, row.payDeleteSetting, row.deleteSendSetting),
            },
            enabled: row.enabled,
            mine: row.connection.ownerId === userId,
            ownerName: row.connection.owner?.name ?? null,
          },
        ]
      : [],
  );
  // An App the Brick already has, shared or lent, is not offered again
  const added = new Set((await prisma.botMcpServer.findMany({ where: { botId, connectionId: { not: null } }, select: { connectionId: true } })).map((row) => row.connectionId));
  return {
    bot: { id: bot.id, name: bot.name, room: bot.room.name },
    roles,
    shares,
    mine: mine.filter((app) => !added.has(app.id)).map((app) => ({ connectionId: app.id, name: app.name, source: app.source, catalogKey: app.catalogKey })),
  };
}

/** The roles named have to be roles of the universe the Brick stands in. */
async function checkRoleIds(universeId: string, roleIds: string[]): Promise<string[]> {
  const known = new Set((await shareRoles(universeId)).map((role) => role.id));
  const chosen = [...new Set(roleIds)];
  if (chosen.some((id) => !known.has(id))) throw new ShareError(400, 'That role is not one of this universe’s');
  return chosen;
}

const ALL_ASK = { lookUp: 'asksFirst', make: 'asksFirst', change: 'asksFirst', deleteSend: 'asksFirst' } as const;

/** Add the caller's own connected App to a map Brick, or change who may use it and what it may do. */
export async function setShare(botId: string, userId: string, connectionId: string, input: ShareInput): Promise<{ serverId: string; created: boolean }> {
  const bot = await managedMapBot(botId, userId);
  const connection = await prisma.appConnection.findFirst({
    where: { id: connectionId, ownerId: userId },
    select: { id: true, name: true, source: true, providerToolkit: true, catalogKey: true, serverUrl: true },
  });
  if (!connection) throw NOT_FOUND();
  const roleIds = input.audience === 'roles' ? await checkRoleIds(bot.room.world.universeId, input.roleIds) : [];
  return prisma.$transaction(async (tx) => {
    await lockBotForApps(tx, botId);
    // The place the owner chose for is the place it still stands in: a move holds the Brick too
    const stands = await tx.bot.findUnique({ where: { id: botId }, select: { roomId: true } });
    if (stands?.roomId !== bot.roomId) throw new ShareError(409, 'This Brick was moved. Open it again.');
    // Held before it is read: taking a lend back deletes its grants, and must not delete one that is becoming a share
    await tx.$queryRaw`SELECT 1 AS one FROM "bot_mcp_servers" WHERE "bot_id" = ${botId} AND "connection_id" = ${connectionId} FOR UPDATE`;
    const existing = await tx.botMcpServer.findFirst({ where: { botId, connectionId } });
    // Asked only when something is added here: a share that is there can always be narrowed, whatever else came to the Brick since
    const same = !existing || existing.audience === null ? await sameAppOnBrick(tx, botId, connection, { exceptConnectionId: connectionId }) : null;
    if (same) {
      const whose = same.ownerId === userId ? `Your other ${same.name}` : same.ownerName ? `${same.ownerName}’s ${same.name}` : same.name;
      throw new ShareError(409, `${whose} is already on this Brick. Take it off first.`);
    }
    if (!existing) await claimAppSlot(tx, botId);
    // A grant already there through a lend was set up by whoever manages the Brick. As the owner's share it starts afresh:
    // nothing chosen on it before (headings, moved tools, confirmations, its switch) carries over
    const lent = existing !== null && existing.audience === null;
    const settings: ShareInput['settings'] | null = input.settings ?? (existing && !lent ? null : ALL_ASK);
    let payDeleteSetting: string | null | undefined;
    if (existing && !lent && settings) {
      const before = {
        settings: { looksUp: existing.lookUpSetting as Setting, makesNew: existing.makeSetting as Setting, changesThings: existing.changeSetting as Setting, deletesOrSends: existing.deleteSendSetting as Setting },
        payDelete: existing.payDeleteSetting as PayDeleteSetting | null,
      };
      // An older sheet shows one choice for sending and deleting: its Never turns paying and deleting off too, and nothing turns it back on
      payDeleteSetting = settings.payDelete ?? (settings.deleteSend === 'off' && before.payDelete !== null ? 'off' : before.payDelete);
      // A sheet that shows the two rows moves only the row it changes
      if (settings.payDelete !== undefined) {
        const after = { settings: { looksUp: settings.lookUp, makesNew: settings.make, changesThings: settings.change, deletesOrSends: settings.deleteSend }, payDelete: payDeleteSetting as PayDeleteSetting };
        // A row the sheet sends back as it showed it is not one the owner changed
        const shown = tapSetting(null, before.payDelete, before.settings.deletesOrSends);
        payDeleteSetting = await keepOtherRows(tx, existing.id, before, after, { payDelete: settings.payDelete !== shown, changesThings: settings.change !== before.settings.changesThings });
      }
    } else if (!existing || lent) {
      payDeleteSetting = settings?.payDelete ?? null;
    }
    const data = {
      audience: input.audience,
      audienceRoles: input.audience === 'roles' ? roleIds : Prisma.DbNull,
      ...(settings
        ? { lookUpSetting: settings.lookUp, makeSetting: settings.make, changeSetting: settings.change, deleteSendSetting: settings.deleteSend }
        : {}),
      ...(payDeleteSetting !== undefined ? { payDeleteSetting } : {}),
    };
    if (!existing) {
      const made = await tx.botMcpServer.create({ data: { botId, connectionId, name: connection.name, serverUrl: '', ...data } });
      return { serverId: made.id, created: true };
    }
    if (lent) await tx.botMcpTool.deleteMany({ where: { serverId: existing.id } });
    await tx.botMcpServer.update({
      where: { id: existing.id },
      data: {
        ...data,
        ...(lent ? { enabled: true, legacyText: false, toolsCut: false, toolsSeen: null, appActionsVersion: null } : {}),
        policyRevision: { increment: 1 },
      },
    });
    // A card that still waits, or an approval not started, was made under the earlier choice
    await endApprovalsForServers(tx, [existing.id]);
    return { serverId: existing.id, created: false };
  });
}

/** Take a shared App off a map Brick: its owner, or anyone who manages the Brick. Cards waiting on it end with it. */
export async function removeShare(botId: string, userId: string, connectionId: string): Promise<void> {
  await managedMapBot(botId, userId);
  await prisma.$transaction(async (tx) => {
    // The Brick, then the share, then its cards: the order a save takes, so the two never wait on each other and no card is made in between
    await lockBotForApps(tx, botId);
    await tx.$queryRaw`SELECT 1 AS one FROM "bot_mcp_servers" WHERE "bot_id" = ${botId} AND "connection_id" = ${connectionId} FOR UPDATE`;
    const row = await tx.botMcpServer.findFirst({ where: { botId, connectionId, audience: { not: null } }, select: { id: true } });
    if (!row) return;
    await endApprovalsForServers(tx, [row.id]);
    await tx.botMcpServer.delete({ where: { id: row.id } });
  });
}

/**
 * A Brick moved to another room by someone who is not the App's owner: "everyone" or a role there is not what the owner chose, so
 * the share goes back to only them (their headings stay) and what waited on it ends. They can open it again for the new place.
 * Runs inside the move's own transaction, with the Brick held: a move that fails narrows nothing.
 */
export async function narrowSharesAfterMove(tx: Prisma.TransactionClient, botId: string, moverId: string | null): Promise<void> {
  const rows = await tx.botMcpServer.findMany({
    where: { botId, audience: { in: ['everyone', 'roles'] } },
    select: { id: true, connection: { select: { ownerId: true } } },
  });
  const ids = rows.filter((row) => !moverId || row.connection?.ownerId !== moverId).map((row) => row.id);
  if (ids.length === 0) return;
  await tx.botMcpServer.updateMany({ where: { id: { in: ids } }, data: { audience: 'onlyMe', audienceRoles: Prisma.DbNull, policyRevision: { increment: 1 } } });
  await endApprovalsForServers(tx, ids);
}

/**
 * For a save that names a room: holds the Brick and reads where it is now, so that a save which started before another move is
 * treated as the move it then is. Narrows as above when the room changes, and says whether it did change.
 */
export async function holdForRoomSave(tx: Prisma.TransactionClient, botId: string, toRoomId: string, moverId: string | null): Promise<boolean> {
  await lockBotForApps(tx, botId);
  const held = await tx.bot.findUnique({ where: { id: botId }, select: { roomId: true } });
  if (!held?.roomId || held.roomId === toRoomId) return false;
  await narrowSharesAfterMove(tx, botId, moverId);
  return true;
}

/**
 * What a shared App may do is its owner's choice alone: another manager of the Brick may turn it off or take it off, and may
 * never change its headings, move its tools or switch it back on. Does nothing for a grant that is not a share.
 */
export async function assertOwnShare(botId: string, serverId: string, personId: string): Promise<void> {
  const row = await prisma.botMcpServer.findFirst({
    where: { id: serverId, botId, audience: { not: null } },
    select: { connection: { select: { ownerId: true, owner: { select: { name: true } } } } },
  });
  if (!row?.connection || row.connection.ownerId === personId) return;
  throw new BotSettingsError(403, `Only ${row.connection.owner?.name?.trim() || 'the person whose App this is'} can change what it does`);
}

/** Whether this map Brick has a share of this connection: the ready-made and GitHub links serve a map Brick only then. */
export async function isSharedOnMapBot(botId: string, connectionId: string): Promise<boolean> {
  return (await prisma.botMcpServer.count({ where: { botId, connectionId, audience: { not: null }, bot: { roomId: { not: null }, deletedAt: null } } })) > 0;
}

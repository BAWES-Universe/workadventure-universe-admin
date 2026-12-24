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
import { Prisma, type BotMcpServer } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { canManageBotMcpServers } from '@/lib/bot-permissions';
import { findUserByIdentifier } from '@/lib/user-identifier';
import { ADMIN_KEY, EDITOR_KEY, EVERYONE_KEY, worldAccessFor } from '@/lib/roles';
import { claimAppSlot, lockBotForApps } from '@/lib/bot-limits';
import { endApprovalsForServers } from '@/lib/bot-actions';
import { BotSettingsError } from '@/lib/bot-access-settings';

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
      .object({ lookUp: z.enum(SETTINGS), make: z.enum(SETTINGS), change: z.enum(SETTINGS), deleteSend: z.enum(SETTINGS) })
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

interface MapBot {
  id: string;
  name: string;
  roomId: string;
  createdById: string | null;
  ownerId: string | null;
  deletedAt: Date | null;
  room: { name: string; world: { id: string; name: string; universeId: string; universe: { ownerId: string } } };
}

async function mapBot(botId: string): Promise<MapBot | null> {
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    select: {
      id: true,
      name: true,
      roomId: true,
      createdById: true,
      ownerId: true,
      deletedAt: true,
      room: { select: { name: true, world: { select: { id: true, name: true, universeId: true, universe: { select: { ownerId: true } } } } } },
    },
  });
  return bot && bot.roomId && bot.room && bot.deletedAt === null ? (bot as MapBot) : null;
}

/** The map Brick, when this person manages its Apps. A Brick they don't manage looks exactly like one that does not exist. */
export async function managedMapBot(botId: string, userId: string): Promise<MapBot> {
  const [bot, user] = await Promise.all([mapBot(botId), prisma.user.findUnique({ where: { id: userId }, select: { email: true } })]);
  if (!bot || !user || !(await canManageBotMcpServers(userId, user.email, bot))) throw NOT_FOUND();
  return bot;
}

/** The roles of the universe a share can name, in their order. Everyone is its own choice, so it is not listed. */
export async function shareRoles(universeId: string): Promise<Array<{ id: string; key: string; name: string }>> {
  return prisma.role.findMany({
    where: { universeId, key: { not: EVERYONE_KEY } },
    orderBy: { position: 'desc' },
    select: { id: true, key: true, name: true },
  });
}

/** The roles this person holds where the Brick stands, as they count for its own permission rules. */
async function rolesHeld(userId: string, bot: MapBot): Promise<Set<string>> {
  const { world } = bot.room;
  const member = await prisma.worldMember.findFirst({ where: { worldId: world.id, userId }, select: { tags: true } });
  const { roles } = await worldAccessFor({ userId, worldId: world.id, universeId: world.universeId, worldTags: member?.tags ?? [] });
  const held = new Set(roles.map((role) => role.id));
  // The universe's owner is its Admin, whether or not a row says so
  if (world.universe.ownerId === userId) {
    const builtIn = await prisma.role.findMany({ where: { universeId: world.universeId, key: { in: [ADMIN_KEY, EDITOR_KEY] } }, select: { id: true } });
    for (const role of builtIn) held.add(role.id);
  }
  return held;
}

const roleIdsOf = (value: Prisma.JsonValue | null): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []);

/** Who the App's owner is told is asking, and how the Brick reaches that owner. For the bot server only. */
export interface AskOwner {
  ownerUuid: string;
  ownerMatrixUserId: string | null;
  /** The asker as the card names them, such as "Sara (Staff)" */
  askerLabel: string;
  /** Where they asked: the room's name */
  place: string;
}

export type ShareVerdict = { allowed: false; reason: 'gone' | 'not_owner' } | { allowed: true; ownerId: string; askOwner: AskOwner | null };

/**
 * May the person asking use this shared App here, right now? Read on every use. `forOwner` is never true for a map Brick (only a
 * person's own Brick works on its own), so it is refused.
 */
export async function checkShare(
  row: Pick<BotMcpServer, 'botId' | 'audience' | 'audienceRoles'>,
  connectionOwnerId: string,
  input: { requesterKey?: string; forOwner?: boolean },
): Promise<ShareVerdict> {
  const bot = await mapBot(row.botId);
  if (!bot || !row.audience) return { allowed: false, reason: 'gone' };
  const owner = await prisma.user.findUnique({ where: { id: connectionOwnerId }, select: { id: true, uuid: true, email: true, matrixChatId: true } });
  if (!owner || !(await canManageBotMcpServers(owner.id, owner.email, bot))) return { allowed: false, reason: 'gone' };
  if (input.forOwner === true) return { allowed: false, reason: 'not_owner' };
  const asker = input.requesterKey ? await findUserByIdentifier(input.requesterKey) : null;
  const signedIn = asker && !asker.isGuest ? asker : null;
  if (signedIn?.id === owner.id) return { allowed: true, ownerId: owner.id, askOwner: null };

  let roleName: string | null = null;
  if (row.audience === 'onlyMe') return { allowed: false, reason: 'not_owner' };
  if (row.audience === 'roles') {
    if (!signedIn) return { allowed: false, reason: 'not_owner' };
    const held = await rolesHeld(signedIn.id, bot);
    const chosen = roleIdsOf(row.audienceRoles);
    const match = (await shareRoles(bot.room.world.universeId)).find((role) => chosen.includes(role.id) && held.has(role.id));
    if (!match) return { allowed: false, reason: 'not_owner' };
    roleName = match.name;
  }
  // A guest has no account, so the card never names them by anything they typed about themselves
  const name = signedIn?.name?.trim() || 'Someone';
  return {
    allowed: true,
    ownerId: owner.id,
    askOwner: {
      ownerUuid: owner.uuid,
      ownerMatrixUserId: owner.matrixChatId,
      askerLabel: (roleName ? `${name} (${roleName})` : name).slice(0, 200),
      place: bot.room.name,
    },
  };
}

export interface SharedAppView {
  serverId: string;
  connectionId: string;
  name: string;
  audience: Audience;
  roleIds: string[];
  settings: { lookUp: Setting; make: Setting; change: Setting; deleteSend: Setting };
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
  const connection = await prisma.appConnection.findFirst({ where: { id: connectionId, ownerId: userId }, select: { id: true, name: true } });
  if (!connection) throw NOT_FOUND();
  const roleIds = input.audience === 'roles' ? await checkRoleIds(bot.room.world.universeId, input.roleIds) : [];
  return prisma.$transaction(async (tx) => {
    await lockBotForApps(tx, botId);
    const existing = await tx.botMcpServer.findFirst({ where: { botId, connectionId } });
    if (!existing) await claimAppSlot(tx, botId);
    const settings = input.settings ?? (existing ? null : ALL_ASK);
    const data = {
      audience: input.audience,
      audienceRoles: input.audience === 'roles' ? roleIds : Prisma.DbNull,
      ...(settings
        ? { lookUpSetting: settings.lookUp, makeSetting: settings.make, changeSetting: settings.change, deleteSendSetting: settings.deleteSend }
        : {}),
    };
    if (!existing) {
      const made = await tx.botMcpServer.create({ data: { botId, connectionId, name: connection.name, serverUrl: '', ...data } });
      return { serverId: made.id, created: true };
    }
    await tx.botMcpServer.update({ where: { id: existing.id }, data: { ...data, policyRevision: { increment: 1 } } });
    // A card that still waits, or an approval not started, was made under the earlier choice
    await endApprovalsForServers(tx, [existing.id]);
    return { serverId: existing.id, created: false };
  });
}

/** Take a shared App off a map Brick: its owner, or anyone who manages the Brick. Cards waiting on it end with it. */
export async function removeShare(botId: string, userId: string, connectionId: string): Promise<void> {
  await managedMapBot(botId, userId);
  await prisma.$transaction(async (tx) => {
    const row = await tx.botMcpServer.findFirst({ where: { botId, connectionId, audience: { not: null } }, select: { id: true } });
    if (!row) return;
    await endApprovalsForServers(tx, [row.id]);
    await tx.botMcpServer.delete({ where: { id: row.id } });
  });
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

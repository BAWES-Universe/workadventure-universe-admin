/**
 * The check behind a map Brick's shared Apps (lib/map-share.ts): may this person use one, here, right now? In its own module
 * because lib/bot-actions and lib/app-connections ask it, and lib/map-share ends approvals through lib/bot-actions.
 */
import { type BotMcpServer, type Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { canManageThisBot } from '@/lib/bot-permissions';
import { findUserByIdentifier } from '@/lib/user-identifier';
import { looseName } from '@/lib/app-same';
import { ADMIN_KEY, EDITOR_KEY, EVERYONE_KEY, worldAccessFor } from '@/lib/roles';

export interface MapBot {
  id: string;
  name: string;
  roomId: string;
  createdById: string | null;
  ownerId: string | null;
  deletedAt: Date | null;
  room: { name: string; world: { id: string; name: string; universeId: string; universe: { ownerId: string } } };
}

export async function mapBot(botId: string, db: Prisma.TransactionClient = prisma): Promise<MapBot | null> {
  const bot = await db.bot.findUnique({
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

/** The roles of the universe a share can name, in their order. Everyone is its own choice, so it is not listed. */
export async function shareRoles(universeId: string, db: Prisma.TransactionClient = prisma): Promise<Array<{ id: string; key: string; name: string }>> {
  return db.role.findMany({
    where: { universeId, key: { not: EVERYONE_KEY } },
    orderBy: { position: 'desc' },
    select: { id: true, key: true, name: true },
  });
}

/** The roles this person holds where the Brick stands, as they count for its own permission rules. */
async function rolesHeld(userId: string, bot: MapBot, db: Prisma.TransactionClient): Promise<Set<string>> {
  const { world } = bot.room;
  const member = await db.worldMember.findFirst({ where: { worldId: world.id, userId }, select: { tags: true } });
  const { roles } = await worldAccessFor({ userId, worldId: world.id, universeId: world.universeId, worldTags: member?.tags ?? [] }, db);
  const held = new Set(roles.map((role) => role.id));
  // The universe's owner is its Admin, whether or not a row says so
  if (world.universe.ownerId === userId) {
    const builtIn = await db.role.findMany({ where: { universeId: world.universeId, key: { in: [ADMIN_KEY, EDITOR_KEY] } }, select: { id: true } });
    for (const role of builtIn) held.add(role.id);
  }
  return held;
}

export const roleIdsOf = (value: Prisma.JsonValue | null): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []);

/** Who the App's owner is told is asking, and how the Brick reaches that owner. For the bot server only. */
export interface AskOwner {
  ownerUuid: string;
  ownerMatrixUserId: string | null;
  /** The asker as the card names them, such as "Sara (Staff)" */
  askerLabel: string;
  /** Where they asked: the room's name */
  place: string;
}

/** A name is its person's to type: nothing in it may pass for the role written after it, or start a line of its own. */
export const plainName = (raw: string | null | undefined): string =>
  (raw ?? '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Ps}\p{Pe}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export type ShareVerdict = { allowed: false; reason: 'gone' | 'not_owner' } | { allowed: true; ownerId: string; askOwner: AskOwner | null };

/**
 * May the person asking use this shared App here, right now? Read on every use. `forOwner` is never true for a use on a map Brick
 * (only a person's own Brick works on its own), so it is refused. The one exception is `listing`: the bot server reads what an App
 * can do once for the whole Brick, naming nobody, and listing is not a use (only the link route says it, for messages that run nothing).
 */
export async function checkShare(
  row: Pick<BotMcpServer, 'botId' | 'audience' | 'audienceRoles'>,
  connectionOwnerId: string,
  input: { requesterKey?: string; forOwner?: boolean; listing?: boolean },
  db: Prisma.TransactionClient = prisma,
): Promise<ShareVerdict> {
  const bot = await mapBot(row.botId, db);
  if (!bot || !row.audience) return { allowed: false, reason: 'gone' };
  const owner = await db.user.findUnique({ where: { id: connectionOwnerId }, select: { id: true, uuid: true, email: true, matrixChatId: true } });
  if (!owner || !(await canManageThisBot(owner.id, owner.email, bot, { creatorPasses: false, db }))) return { allowed: false, reason: 'gone' };
  if (input.forOwner === true) return input.listing === true ? { allowed: true, ownerId: owner.id, askOwner: null } : { allowed: false, reason: 'not_owner' };
  const asker = input.requesterKey ? await findUserByIdentifier(input.requesterKey, db) : null;
  const signedIn = asker && !asker.isGuest ? asker : null;
  if (signedIn?.id === owner.id) return { allowed: true, ownerId: owner.id, askOwner: null };

  let roleName: string | null = null;
  if (row.audience === 'onlyMe') return { allowed: false, reason: 'not_owner' };
  if (row.audience === 'roles') {
    if (!signedIn) return { allowed: false, reason: 'not_owner' };
    const held = await rolesHeld(signedIn.id, bot, db);
    const chosen = roleIdsOf(row.audienceRoles);
    const match = (await shareRoles(bot.room.world.universeId, db)).find((role) => chosen.includes(role.id) && held.has(role.id));
    if (!match) return { allowed: false, reason: 'not_owner' };
    roleName = match.name;
  }
  // A guest has no account, so the card never names them by anything they typed about themselves
  const name = plainName(signedIn?.name) || 'Someone';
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

interface AppIdentity {
  source: string;
  providerToolkit: string | null;
  catalogKey: string | null;
  name: string;
  serverUrl: string;
}

const address = (url: string) => url.trim().replace(/(?<!\/)\/+$/, '').toLowerCase();

/** Whether two Apps would offer a Brick the same actions, so that it could not tell whose to use. */
export function offersTheSame(a: AppIdentity, b: AppIdentity): boolean {
  if (a.source === 'github' || b.source === 'github') return a.source === b.source;
  if (a.source === 'ready_made' || b.source === 'ready_made') return a.source === b.source && looseName(a.providerToolkit) === looseName(b.providerToolkit);
  if (a.catalogKey && a.catalogKey === b.catalogKey) return true;
  return address(a.serverUrl) !== '' && address(a.serverUrl) === address(b.serverUrl);
}

/**
 * The grant on this Brick that offers what this App offers, if there is one. A map Brick takes one of each App: with two, it could
 * not tell whose account a request is for. `sharedOnly` looks only at Apps people share there, for a grant added another way.
 */
export async function sameAppOnBrick(
  db: Prisma.TransactionClient,
  botId: string,
  app: AppIdentity,
  options: { exceptConnectionId?: string; sharedOnly?: boolean } = {},
): Promise<{ name: string; ownerId: string | null; ownerName: string | null } | null> {
  const rows = await db.botMcpServer.findMany({
    where: { botId, connectionId: { not: null }, ...(options.sharedOnly ? { audience: { not: null } } : {}) },
    select: {
      connectionId: true,
      connection: { select: { source: true, providerToolkit: true, catalogKey: true, name: true, serverUrl: true, ownerId: true, owner: { select: { name: true } } } },
    },
  });
  const found = rows.find((row) => row.connectionId !== options.exceptConnectionId && row.connection && offersTheSame(app, row.connection))?.connection;
  return found ? { name: found.name, ownerId: found.ownerId, ownerName: found.owner?.name?.trim() || null } : null;
}

import { prisma } from '@/lib/db';
import { has } from '@/lib/permissions';
import { ADMIN_KEY, permissionsForWorld, worldAccessFor } from '@/lib/roles';
import { verdictFor } from '@/lib/bot-rules';
import { isSuperAdmin } from '@/lib/super-admin';
import { ownsBrick } from '@/lib/brick';
import { isLockedOut } from '@/lib/room-entry';
import { isBannedFromRoom } from '@/lib/banned';

/**
 * Checks if a user can manage bots in a specific room (#423).
 * Returns true if:
 * 1. User is the Universe owner, OR
 * 2. User's permissions in the room's world include Manage bots: Everyone's, Member's, and every role of theirs that
 *    works in that world (the same number the game gets, see permissionsForWorld). A person with no universe
 *    membership is read from their world tags, so an admin or editor there keeps what the tags gave them.
 * Nobody but the owner manages anything in a world they are banned from. `bansAside` asks what their roles alone say,
 * for what a ban, which can run out, must not undo (a Brick's home).
 */
export async function canManageBots(userId: string, roomId: string, options: { bansAside?: boolean } = {}): Promise<boolean> {
  const room = await prisma.room.findUnique({
    where: { id: roomId },
    select: { world: { select: { id: true, universeId: true, universe: { select: { ownerId: true } } } } },
  });
  if (!room) return false;

  if (room.world.universe.ownerId === userId) return true;

  const member = await prisma.worldMember.findFirst({
    where: { worldId: room.world.id, userId },
    select: { tags: true },
  });
  const permissions = await permissionsForWorld({
    userId,
    worldId: room.world.id,
    universeId: room.world.universeId,
    worldTags: member?.tags ?? [],
  });
  return has(permissions, 'MANAGE_BOTS') && (!!options.bansAside || !(await isBannedFromRoom(userId, roomId)));
}


export interface ManagedBot {
  id: string;
  createdById: string | null;
  /** Null for a Brick (game #1992), which has no room: then only `ownerId` decides. */
  roomId: string | null;
  /** The person a Brick belongs to. Null for a room bot. */
  ownerId: string | null;
  /** Set while a Brick waits deleted (game #1996): then nobody manages it, its owner included, until Undo. */
  deletedAt: Date | null;
}

/**
 * Answers kept for one request that asks about many bots for the same person (the list of a room's bots): the person's
 * standing in a room is the same for every bot in it, so it is worked out once, and the bots' own rules are read in one query
 * (`preloadBotRules`) instead of one per bot. Only ever for one person and one request; never keep one between requests.
 */
export type ManageMemo = Map<string, unknown>;

type BotRule = { roleId: string | null; userId: string | null; allow: bigint | number | null; deny: bigint | number | null };

function once<T>(memo: ManageMemo | undefined, key: string, work: () => Promise<T>): Promise<T> {
  if (!memo) return work();
  const known = memo.get(key) as Promise<T> | undefined;
  if (known) return known;
  const started = work();
  memo.set(key, started);
  return started;
}

/** Reads the manage rules of all these bots in one query and puts them in the memo, so each bot's check does not read its own. */
export async function preloadBotRules(memo: ManageMemo, botIds: string[]): Promise<void> {
  if (botIds.length === 0) return;
  const rules = await prisma.botAccessRule.findMany({
    where: { botId: { in: botIds } },
    select: { botId: true, roleId: true, userId: true, allow: true, deny: true },
  });
  const byBot = new Map<string, BotRule[]>(botIds.map((id) => [id, []]));
  for (const { botId, ...rule } of rules) byBot.get(botId)?.push(rule as BotRule);
  for (const [botId, list] of byBot) memo.set(`rules:${botId}`, Promise.resolve(list));
}

/**
 * Whether someone still belongs to the universe. Rules are kept when a person leaves (and a rule for Everyone reaches
 * people who never joined), so a Yes on Manage this bot only counts while they are a member: a world membership row
 * (written some other way, read as before) or a universe membership.
 */
async function stillInUniverse(userId: string, universeId: string, inAWorld: boolean): Promise<boolean> {
  if (inAWorld) return true;
  const membership = await prisma.universeMember.findUnique({
    where: { universeId_userId: { universeId, userId } },
    select: { id: true },
  });
  return membership !== null;
}

/**
 * Whether someone manages this one bot (#427): what canManageBots says for its room, then the bot's own "Manage this
 * bot" rules. A rule of theirs says Yes or No (their own row first, then their roles' rows, a Yes from any role beating
 * a No from another); with none, the room answer stands. A Yes only counts for someone still in the universe. The bot's
 * creator (when `creatorPasses`), the owner of the universe, super admins and Admin always manage it, whatever a rule
 * says. A bot with no rules answers exactly as canManageBots does.
 *
 * A Brick (game #1992) has no room, so none of that applies: only its owner manages it. Nobody else does, a super admin
 * included, because managing a Brick reaches its owner's private chats, memory and apps.
 *
 * A current ban from the room's world takes all of it away, from the creator too; the owner and super admins keep it.
 * `bansAside` leaves bans out, for what a ban, which can run out, must not undo (a Brick's own AI key).
 */
export async function canManageThisBot(
  userId: string,
  userEmail: string | null,
  bot: ManagedBot,
  options: { creatorPasses: boolean; memo?: ManageMemo; bansAside?: boolean },
): Promise<boolean> {
  const manages = await managesUnlessBanned(userId, userEmail, bot, options);
  const roomId = bot.roomId;
  if (!manages || roomId === null || options.bansAside || isSuperAdmin(userEmail)) return manages;
  return !(await once(options.memo, `${userId}:banned:${roomId}`, () => isBannedFromRoom(userId, roomId)));
}

async function managesUnlessBanned(
  userId: string,
  userEmail: string | null,
  bot: ManagedBot,
  options: { creatorPasses: boolean; memo?: ManageMemo; bansAside?: boolean },
): Promise<boolean> {
  const roomId = bot.roomId;
  if (roomId === null) return ownsBrick(bot, userId);
  if (isSuperAdmin(userEmail)) return true;
  const { memo } = options;
  // A room open to chosen roles keeps out the people who run its Bricks too, when they are not on its list
  const lockedOut = () => (options.bansAside ? isLockedOut(userId, roomId, { bansAside: true }) : isLockedOut(userId, roomId));
  if (await once(memo, `${userId}:${options.bansAside ? 'locked-by-role' : 'locked'}:${roomId}`, lockedOut)) return false;
  if (options.creatorPasses && bot.createdById === userId) return true;

  const roomManages = () =>
    once(memo, `${userId}:${options.bansAside ? 'roles' : 'manage'}:${roomId}`, () =>
      options.bansAside ? canManageBots(userId, roomId, { bansAside: true }) : canManageBots(userId, roomId),
    );
  const rules = await once(memo, `rules:${bot.id}`, () =>
    prisma.botAccessRule.findMany({
      where: { botId: bot.id },
      select: { roleId: true, userId: true, allow: true, deny: true },
    }),
  );
  if (rules.length === 0) return roomManages();

  // Who they are in this room is the same for every bot in it; only the bot's own rules below differ
  const standing = await once(memo, `${userId}:standing:${roomId}`, async () => {
    const room = await prisma.room.findUnique({
      where: { id: roomId },
      select: { world: { select: { id: true, universeId: true, universe: { select: { ownerId: true } } } } },
    });
    if (!room) return null;
    if (room.world.universe.ownerId === userId) return { owner: true as const };
    const member = await prisma.worldMember.findFirst({
      where: { worldId: room.world.id, userId },
      select: { tags: true },
    });
    const worldTags = member?.tags ?? [];
    const access = await worldAccessFor({ userId, worldId: room.world.id, universeId: room.world.universeId, worldTags });
    return { owner: false as const, room, member, worldTags, ...access };
  });
  if (!standing) return roomManages();
  if (standing.owner) return true;
  const { room, member, worldTags, permissions, roles } = standing;
  if (has(permissions, 'ADMINISTRATOR') || roles.some((role) => role.key === ADMIN_KEY) || worldTags.includes(ADMIN_KEY)) {
    return true;
  }

  const roleIds = new Set(roles.map((role) => role.id));
  const verdict = verdictFor(
    'manage',
    rules.find((rule) => rule.userId === userId) ?? null,
    rules.filter((rule) => rule.roleId && roleIds.has(rule.roleId)),
  );
  if (verdict === 'yes') return stillInUniverse(userId, room.world.universeId, member !== null);
  if (verdict === 'no') return false;
  return roomManages();
}

/**
 * Checks if a user can see and change a bot's MCP servers.
 * Returns true for anyone who can manage bots in its room (see canManageBots) and
 * super admins; then the bot's own Manage rules apply (see canManageThisBot). The
 * bot's creator gets no extra way in: someone who has lost Manage bots in the room
 * can no longer change the bot's tools, the same as they can no longer edit or
 * delete the bot. A Brick's are its owner's alone.
 */
export async function canManageBotMcpServers(
  userId: string,
  userEmail: string | null,
  bot: ManagedBot,
  memo?: ManageMemo
): Promise<boolean> {
  return canManageThisBot(userId, userEmail, bot, { creatorPasses: false, memo });
}

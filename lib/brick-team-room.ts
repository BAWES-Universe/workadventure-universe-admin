/**
 * The team chat of a Brick a team shares, step 2: which room it is, and who may be in it now.
 *
 * The game's bot server makes the room and keeps the people in it matched to this list. Orbit holds the one room of each
 * Brick and nothing that is said there. Who may be in it is never stored: it is read from the Brick's people each time
 * (lib/brick-members.ts), so someone who leaves, is taken off or is banned is out of the list at once.
 *
 * A team chat is for two people or more. A Brick nobody else has joined has none to open.
 */
import { prisma } from '@/lib/db';
import { activeMembers, type BrickPart } from '@/lib/brick-members';

export interface TeamRoomPerson {
  uuid: string;
  name: string;
  /** Their chat address, verified by the game when it was reported. Null when they have none yet, or it names two accounts. */
  chatId: string | null;
  part: BrickPart;
  holder: boolean;
}

export interface TeamRoom {
  botId: string;
  name: string;
  roomId: string | null;
  /** Somebody besides the holder has joined: there is a team to chat with. */
  shared: boolean;
  people: TeamRoomPerson[];
}

const alive = { roomId: null, deletedAt: null };

/** The team chat of a Brick and who may be in it now. Null for a room bot, a deleted Brick or none at all. */
export async function teamRoom(botId: string): Promise<TeamRoom | null> {
  const bot = await prisma.bot.findFirst({ where: { id: botId, ...alive }, select: { name: true, ownerId: true, teamChat: { select: { roomId: true } } } });
  if (!bot?.ownerId) return null;
  const members = await activeMembers(botId);
  const [users, holderBan] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: [bot.ownerId, ...members.map((member) => member.userId)] } }, select: { id: true, uuid: true, name: true, matrixChatId: true, isGuest: true } }),
    prisma.ban.findFirst({ where: { userId: bot.ownerId, universeId: null, worldId: null, isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }, select: { id: true } }),
  ]);

  // An address belongs here only to the one account that holds it now: one two accounts claim, or one that moved to another
  // account since the line above read it, could let the wrong person read the team
  const claimed = users.flatMap((user) => (user.matrixChatId ? [user.matrixChatId] : []));
  const claims = claimed.length === 0 ? [] : await prisma.user.findMany({ where: { matrixChatId: { in: claimed } }, select: { id: true, matrixChatId: true } });
  const heldBy = new Map<string, string | null>();
  for (const claim of claims) heldBy.set(claim.matrixChatId!, heldBy.has(claim.matrixChatId!) ? null : claim.id);

  const byId = new Map(users.map((user) => [user.id, user]));
  const person = (userId: string, part: BrickPart, holder: boolean): TeamRoomPerson[] => {
    const user = byId.get(userId);
    if (!user || user.isGuest) return [];
    const chatId = user.matrixChatId && heldBy.get(user.matrixChatId) === user.id ? user.matrixChatId : null;
    return [{ uuid: user.uuid, name: user.name ?? '', chatId, part, holder }];
  };
  const people = [...(holderBan ? [] : person(bot.ownerId, 'runs', true)), ...members.flatMap((member) => person(member.userId, member.part, false))];
  return { botId, name: bot.name, roomId: bot.teamChat?.roomId ?? null, shared: members.length > 0, people };
}

/** Whether this account is in this Brick's team chat now: the same list the chat itself is matched to. */
export async function onBrickTeam(botId: string, userId: string): Promise<boolean> {
  const [room, user] = await Promise.all([teamRoom(botId), prisma.user.findUnique({ where: { id: userId }, select: { uuid: true } })]);
  return !!user && !!room?.shared && room.people.some((person) => person.uuid === user.uuid);
}

/** Whether this account is in the team chat that this room is. A room that is no Brick's team chat has nobody in it here. */
export async function inTeamRoom(roomId: string, userId: string): Promise<boolean> {
  const chat = await prisma.brickTeamChat.findUnique({ where: { roomId }, select: { botId: true } });
  return !!chat && onBrickTeam(chat.botId, userId);
}

/**
 * Keeps the room the bot server made as this Brick's team chat. The first one kept stays: two servers making one at once
 * both get the same answer. `replaces` swaps out a room that is gone, only while it is still the one kept. Null when there
 * is no such Brick or the room is already another Brick's.
 */
export async function keepTeamRoom(botId: string, roomId: string, replaces: string | null = null): Promise<{ roomId: string } | null> {
  if (!(await prisma.bot.findFirst({ where: { id: botId, ...alive }, select: { id: true } }))) return null;
  if (replaces) {
    try {
      await prisma.brickTeamChat.updateMany({ where: { botId, roomId: replaces }, data: { roomId, createdAt: new Date() } });
    } catch (error) {
      // The new room is already another Brick's: refused, and both keep what they had
      if ((error as { code?: unknown })?.code === 'P2002') return null;
      throw error;
    }
  }
  await prisma.brickTeamChat.createMany({ data: [{ botId, roomId }], skipDuplicates: true });
  const kept = await prisma.brickTeamChat.findUnique({ where: { botId }, select: { roomId: true } });
  return kept ? { roomId: kept.roomId } : null;
}

/** The team chats there are, or the one a room is. The bot server asks, to know a team room from any other. */
export async function teamRooms(roomId?: string | null): Promise<{ botId: string; roomId: string }[]> {
  return prisma.brickTeamChat.findMany({
    where: { bot: alive, ...(roomId ? { roomId } : {}) },
    select: { botId: true, roomId: true },
    orderBy: { botId: 'asc' },
  });
}

/** The team chat rooms of these Bricks, by Brick id, for someone who may be in them. */
export async function teamRoomsOf(botIds: string[]): Promise<Record<string, string>> {
  if (botIds.length === 0) return {};
  const rows = await prisma.brickTeamChat.findMany({ where: { botId: { in: botIds }, bot: alive }, select: { botId: true, roomId: true } });
  return Object.fromEntries(rows.map((row) => [row.botId, row.roomId]));
}

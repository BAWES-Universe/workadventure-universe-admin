import { createHash, randomUUID } from 'crypto';
import { prisma } from '@/lib/db';
import { BUDGET_PATH, LIMITS_PATH, superAdmins, toTell } from './check';
import { warningMessage, type WarningFacts } from './values';
import { monthOf } from '@/lib/meter-values';

/**
 * The same warnings, said in the super admin's Universe chat by their own Brick. Orbit cannot send chat: the bot server asks for what is
 * waiting, says it in the Brick's direct chat with that person (never a room or a group), and reports it sent.
 *
 * One message per warning, person and step. The key is stable, and the bot server remembers what it has said by it, so an answer that is
 * lost on the way back never says a thing twice.
 */

/** How long a claimed message is left with one bot server before another may try it. */
export const LEASE_MS = 5 * 60 * 1000;

export interface BudgetMessage {
  key: string;
  botId: string;
  /** The person's chat address. */
  address: string;
  text: string;
}

const keyOf = (warningId: string, level: string, userId: string) => `budget-${createHash('sha256').update(`${warningId}|${level}|${userId}`).digest('hex').slice(0, 40)}`;

/** The person's own Brick: "Your Brick", or else the oldest Brick of their own. Never somebody else's. */
async function brickOf(userId: string): Promise<string | null> {
  const usable = { ownerId: userId, roomId: null, deletedAt: null, goneAt: null, enabled: true };
  const chosen = await prisma.defaultBrick.findUnique({ where: { userId }, select: { botId: true } });
  if (chosen?.botId) {
    const bot = await prisma.bot.findFirst({ where: { id: chosen.botId, ...usable }, select: { id: true } });
    if (bot) return bot.id;
  }
  const own = await prisma.bot.findFirst({ where: usable, orderBy: { createdAt: 'asc' }, select: { id: true } });
  return own?.id ?? null;
}

/** Whether warnings can be said to this person in chat at all: it takes a chat address and a Brick of their own. */
export async function canBeToldInChat(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { matrixChatId: true } });
  return !!user?.matrixChatId && !!(await brickOf(userId));
}

export function pageUrl(path: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const base = (env.NEXT_PUBLIC_API_URL || env.ADMIN_API_URL || '').replace(/\/+$/, '');
  return base ? `${base}${path}` : null;
}

/** What is waiting to be said. A person with no Brick or no chat address still has the warning on Orbit home. */
export async function claimMessages(now = new Date()): Promise<BudgetMessage[]> {
  const all = await prisma.budgetWarning.findMany({ where: { closedAt: null }, orderBy: { openedAt: 'asc' } });
  // A limit's warning is about its month: one not yet closed when the month turns is no longer true, and is not sent
  const open = all.filter((warning) => !/^(limit|share)_/.test(warning.item) || warning.openedAt >= monthOf(now).start);
  if (!open.length) return [];
  const lease = randomUUID();
  const out: BudgetMessage[] = [];
  for (const admin of await superAdmins()) {
    if (!admin.matrixChatId) continue;
    const botId = await brickOf(admin.id);
    if (!botId) continue;
    for (const { warning, level } of toTell(open).tell) {
      const key = keyOf(warning.id, level, admin.id);
      await prisma.budgetWarningMessage.createMany({ data: [{ key, warningId: warning.id, userId: admin.id, level }], skipDuplicates: true });
      const claimed = await prisma.budgetWarningMessage.updateMany({
        where: { key, sentAt: null, OR: [{ leasedAt: null }, { leasedAt: { lte: new Date(now.getTime() - LEASE_MS) } }] },
        data: { leasedAt: now, lease },
      });
      if (claimed.count) out.push({ key, botId, address: admin.matrixChatId, text: warningMessage(warning.facts as unknown as WarningFacts, pageUrl(level === 'soon' || level === 'urgent' ? BUDGET_PATH : LIMITS_PATH)) });
    }
  }
  return out;
}

export async function messageSent(key: string, now = new Date()): Promise<boolean> {
  const result = await prisma.budgetWarningMessage.updateMany({ where: { key, sentAt: null }, data: { sentAt: now } });
  return result.count > 0;
}

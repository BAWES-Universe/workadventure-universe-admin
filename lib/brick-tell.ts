import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

/**
 * One way for Orbit to have a person's own Brick tell them something. Orbit never speaks in a chat: it keeps what is to be said, the
 * bot server reads it (`/api/brick-tellings`), says it in the person's chat with their Brick and confirms. A phone that is away is
 * notified by the chat itself, like any message from a Brick. The same key for the same person is said once.
 */

/** A button on the card: a place in Universe ("#status", "#usage") or an https address. */
export interface TellButton {
  label: string;
  href: string;
}

export interface TellCard {
  title?: string;
  line?: string;
  /** At most two. */
  buttons: TellButton[];
}

export interface TellInput {
  userId: string;
  key: string;
  text: string;
  card?: TellCard;
  /** Not said after this: for news that stops being true. */
  expiresAt?: Date;
  /** The Brick in whose chat it was said, when this answers it: tried first, before the person's own Bricks. */
  botId?: string;
}

export type TellingState = 'waiting' | 'said' | 'could-not';

/** How many of a person's Bricks are offered to say it, oldest first: an order an edit does not change, so a retry asks the same one. */
const BRICKS_TRIED = 10;

/** A person's own Brick that can speak to them. */
const OWN_BRICK = { roomId: null, deletedAt: null, enabled: true } as const;

export async function tellPerson(input: TellInput, db: Pick<Prisma.TransactionClient, 'brickTelling'> = prisma): Promise<void> {
  const card = input.card ? { ...input.card, buttons: input.card.buttons.slice(0, 2) } : undefined;
  await db.brickTelling.createMany({
    data: [{ userId: input.userId, key: input.key.slice(0, 200), text: input.text.slice(0, 1000), card: card as Prisma.InputJsonValue | undefined, expiresAt: input.expiresAt, botId: input.botId }],
    skipDuplicates: true,
  });
}

/** Whether it reached them; null when nothing was kept under this key. */
export async function tellingState(userId: string, key: string): Promise<TellingState | null> {
  const row = await prisma.brickTelling.findUnique({ where: { userId_key: { userId, key: key.slice(0, 200) } }, select: { saidAt: true, failedWhy: true } });
  if (!row) return null;
  return row.saidAt ? 'said' : row.failedWhy ? 'could-not' : 'waiting';
}

/** Takes back what was not said yet, when it is no longer true. */
export async function withdrawTellings(keys: string[], db: Prisma.TransactionClient = prisma): Promise<void> {
  if (keys.length === 0) return;
  await db.brickTelling.updateMany({ where: { key: { in: keys }, saidAt: null, failedWhy: null }, data: { failedWhy: 'stale' } });
}

export interface Telling {
  id: string;
  matrixUserId: string;
  /** The Brick in whose chat it was asked, then the person's own: the first one they have a chat with says it. */
  botIds: string[];
  text: string;
  card: TellCard | null;
}

/** What was said, or never can be, is kept this long (the usual 90 days for a log of notices). */
const KEPT_MS = 90 * 24 * 60 * 60_000;

/**
 * What is to be said now, oldest first. One with nobody to say it to yet (no chat address, no Brick) waits.
 *
 * One stays listed until `keepTelling` confirms it, so the same one can be handed out twice. Whoever sends it must use its `id` as the
 * chat's transaction id (the bot server sends `tell-<id>`, and after an unsure send tries only the same Brick), so a lost confirmation
 * never makes it two messages.
 */
export async function tellingsToSay(now: Date = new Date(), limit = 50): Promise<Telling[]> {
  await prisma.brickTelling.updateMany({ where: { saidAt: null, failedWhy: null, expiresAt: { lte: now } }, data: { failedWhy: 'stale' } });
  await prisma.brickTelling.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - KEPT_MS) }, OR: [{ saidAt: { not: null } }, { failedWhy: { not: null } }] } });
  // The Bricks in whose chats these answer, while they are still there and on: one can say it to someone with no Brick of their own
  const named = await prisma.brickTelling.findMany({ where: { saidAt: null, failedWhy: null, botId: { not: null } }, distinct: ['botId'], select: { botId: true } });
  const there = named.length ? await prisma.bot.findMany({ where: { id: { in: named.flatMap((row) => (row.botId ? [row.botId] : [])) }, deletedAt: null, enabled: true }, select: { id: true } }) : [];
  const on = new Set(there.map((brick) => brick.id));
  const rows = await prisma.brickTelling.findMany({
    // Only those with somebody to say them, asked before the limit: ones still waiting for a Brick never crowd out the rest
    where: { saidAt: null, failedWhy: null, user: { matrixChatId: { not: null } }, OR: [{ user: { bricks: { some: OWN_BRICK } } }, { botId: { in: [...on] } }] },
    orderBy: { createdAt: 'asc' },
    take: limit,
    select: { id: true, userId: true, text: true, card: true, botId: true, user: { select: { matrixChatId: true } } },
  });
  if (rows.length === 0) return [];
  const bricks = await prisma.bot.findMany({
    where: { ownerId: { in: Array.from(new Set(rows.map((row) => row.userId))) }, ...OWN_BRICK },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, ownerId: true },
  });
  return rows.flatMap((row) => {
    const own = bricks.filter((brick) => brick.ownerId === row.userId).map((brick) => brick.id);
    const asked = row.botId && on.has(row.botId) ? [row.botId] : [];
    const botIds = [...asked, ...own.filter((id) => id !== row.botId)].slice(0, BRICKS_TRIED);
    if (botIds.length === 0 || !row.user.matrixChatId) return [];
    return [{ id: row.id, matrixUserId: row.user.matrixChatId, botIds, text: row.text, card: (row.card ?? null) as TellCard | null }];
  });
}

/** What became of one: it reached the chat, or it never can (and why). Safe to say twice. */
export async function keepTelling(id: string, outcome: { said: true } | { said: false; why: string }, now: Date = new Date()): Promise<boolean> {
  const row = await prisma.brickTelling.findUnique({ where: { id }, select: { id: true } });
  if (!row) return false;
  await prisma.brickTelling.updateMany({ where: { id, saidAt: null }, data: outcome.said ? { saidAt: now, failedWhy: null } : { failedWhy: outcome.why.slice(0, 20) } });
  return true;
}

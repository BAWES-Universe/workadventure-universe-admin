import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { ownsBrick } from '@/lib/brick';
import { ownerAskingThrough } from '@/lib/brick-make';
import { cleanFact, factHash, holdsSecret, FACT_MAX_CHARS, FACTS_MAX } from '@/lib/shared-facts';

/**
 * How the owner of a Brick likes things done ("Show dinars first, then dollars."), kept by that one Brick when they
 * correct it (universe-ux #135). Unlike a fact for all Bricks, the bot server saves these itself, with the answer, and the
 * owner sees each one and can change or forget it.
 *
 * The rules, held here:
 * - Only the owner of the Brick has any, in their own direct chat. A bot server reads or writes them only by naming the
 *   owner of that Brick; a room bot, and anyone else, gets the same answer as for a Brick that does not exist.
 * - "Learn from corrections" off saves nothing new and keeps what is there.
 * - Forget (and Undo) drops the words. The times they were said stay, so the bot server takes those lines out of what it
 *   holds of the chat. So do the lines of words changed since, by an edit or by saying them anew.
 * - Nothing that looks like a password or a key is kept.
 */

/** The most forgotten ones remembered for the bot server to drop their lines; the oldest go first. */
const FORGOTTEN_MAX = 200;
/** The most line times one of them keeps of each kind. */
const LINES_MAX = 30;

const text = z.string().max(2000).transform(cleanFact).pipe(z.string().min(1).max(FACT_MAX_CHARS));
const time = z.number().int().positive().max(8_640_000_000_000_000);
export const saveCorrectionSchema = z
  .object({ userId: z.string().trim().min(1).max(255), text, saidAt: time, alsoSaidAt: z.array(time).max(10).optional(), replaces: z.string().min(1).max(64).optional() })
  .strict();
export const editCorrectionSchema = z.object({ text }).strict();
export const learnSchema = z.object({ learn: z.boolean() }).strict();

export interface Correction {
  id: string;
  text: string;
  /** When the line it came from was said, ISO. */
  saidAt: string;
}

const select = { id: true, text: true, saidAt: true } as const;
const shown = (row: { id: string; text: string | null; saidAt: Date }): Correction => ({ id: row.id, text: row.text ?? '', saidAt: row.saidAt.toISOString() });

/** Line times with no repeats, the newest kept. */
const lines = (times: Date[]): Date[] => [...new Set(times.map((at) => at.getTime()))].sort((a, b) => a - b).slice(-LINES_MAX).map((at) => new Date(at));

/** One Brick's writes for one person take turns, so the count is right and two never replace the same one. */
const lockBrick = (tx: Prisma.TransactionClient, botId: string, ownerId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`brick-corrections:${botId}:${ownerId}`}, 0))`;

async function liveRows(botId: string, ownerId: string, db: Prisma.TransactionClient = prisma) {
  return db.brickCorrection.findMany({ where: { botId, ownerId, text: { not: null } }, select, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take: FACTS_MAX });
}

/** Whether `ownerId` owns Brick `botId` now. */
async function isOwnBrick(botId: string, ownerId: string): Promise<{ learn: boolean } | null> {
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { roomId: true, ownerId: true, deletedAt: true, learnsCorrections: true } });
  return bot && ownsBrick(bot, ownerId) ? { learn: bot.learnsCorrections } : null;
}

/** For the owner's own page, newest first. Null for anyone else. */
export async function listCorrections(botId: string, ownerId: string): Promise<{ learn: boolean; items: Correction[] } | null> {
  const brick = await isOwnBrick(botId, ownerId);
  return brick ? { learn: brick.learn, items: (await liveRows(botId, ownerId)).map(shown) } : null;
}

export async function setLearning(botId: string, ownerId: string, learn: boolean): Promise<boolean> {
  const { count } = await prisma.bot.updateMany({ where: { id: botId, ownerId, roomId: null, deletedAt: null }, data: { learnsCorrections: learn } });
  return count > 0;
}

export async function editCorrection(botId: string, ownerId: string, id: string, next: string): Promise<{ item: Correction } | { refused: 'secret' | 'known' | 'gone' }> {
  if (holdsSecret(next)) return { refused: 'secret' };
  if (!(await isOwnBrick(botId, ownerId))) return { refused: 'gone' };
  const textHash = factHash(next);
  return prisma.$transaction(async (tx) => {
    await lockBrick(tx, botId, ownerId);
    const mine = await tx.brickCorrection.findFirst({ where: { id, botId, ownerId, text: { not: null } }, select: { id: true, textHash: true, saidAt: true, alsoSaidAt: true, goneAt: true } });
    if (!mine) return { refused: 'gone' as const };
    const other = await tx.brickCorrection.findUnique({ where: { botId_ownerId_textHash: { botId, ownerId, textHash } }, select: { id: true, text: true } });
    if (other && other.id !== id) {
      if (other.text !== null) return { refused: 'known' as const };
      // A forgotten one with the same words is overtaken by the person writing them
      await tx.brickCorrection.delete({ where: { id: other.id } });
    }
    // Other words: the lines that said the old ones stop counting. A new full stop or capital is not other words
    const gone = textHash === mine.textHash ? {} : { alsoSaidAt: [], goneAt: lines([...mine.goneAt, mine.saidAt, ...mine.alsoSaidAt]) };
    return { item: shown(await tx.brickCorrection.update({ where: { id }, data: { text: next, textHash, ...gone }, select })) };
  });
}

/** Forget, or Undo. False when it is not there (or not theirs). */
export async function forgetCorrection(botId: string, ownerId: string, id: string): Promise<boolean> {
  const { count } = await prisma.brickCorrection.updateMany({ where: { id, botId, ownerId, text: { not: null } }, data: { text: null } });
  return count > 0;
}

export interface CorrectionsForBrick {
  learn: boolean;
  items: { id: string; text: string; saidAt: number }[];
  /** When the lines of forgotten or replaced ones were said: the bot server drops them from what it holds of the chat. */
  dropped: number[];
}

export async function correctionsForBrick(viaBrickId: string, userId: string): Promise<CorrectionsForBrick | null> {
  const ownerId = await ownerAskingThrough(viaBrickId, userId);
  if (!ownerId) return null;
  const mine = { botId: viaBrickId, ownerId };
  const [brick, rows, gone, changed] = await Promise.all([
    isOwnBrick(viaBrickId, ownerId),
    liveRows(viaBrickId, ownerId),
    prisma.brickCorrection.findMany({ where: { ...mine, text: null }, select: { saidAt: true, alsoSaidAt: true, goneAt: true }, orderBy: { updatedAt: 'desc' }, take: FORGOTTEN_MAX }),
    prisma.brickCorrection.findMany({ where: { ...mine, text: { not: null }, goneAt: { isEmpty: false } }, select: { goneAt: true } }),
  ]);
  if (!brick) return null;
  const dropped = [...gone.flatMap((row) => [row.saidAt, ...row.alsoSaidAt, ...row.goneAt]), ...changed.flatMap((row) => row.goneAt)];
  return {
    learn: brick.learn,
    items: rows.map((row) => ({ id: row.id, text: row.text ?? '', saidAt: row.saidAt.getTime() })),
    dropped: [...new Set(dropped.map((at) => at.getTime()))],
  };
}

/**
 * The bot server saves one with its answer. Null for anyone but the owner. `replaces` is the one the new words contradict:
 * it goes in the same step, the newest wins. Saying one that is already there again keeps it, and notes the line.
 */
export async function saveCorrection(viaBrickId: string, input: z.infer<typeof saveCorrectionSchema>): Promise<{ item: Correction } | { refused: 'secret' | 'off' } | null> {
  const ownerId = await ownerAskingThrough(viaBrickId, input.userId);
  if (!ownerId) return null;
  if (holdsSecret(input.text)) return { refused: 'secret' };
  const textHash = factHash(input.text);
  const key = { botId_ownerId_textHash: { botId: viaBrickId, ownerId, textHash } };
  return prisma.$transaction(async (tx) => {
    await lockBrick(tx, viaBrickId, ownerId);
    const brick = await tx.bot.findUnique({ where: { id: viaBrickId }, select: { learnsCorrections: true } });
    if (!brick?.learnsCorrections) return { refused: 'off' as const };
    if (input.replaces) await tx.brickCorrection.updateMany({ where: { id: input.replaces, botId: viaBrickId, ownerId, text: { not: null }, NOT: { textHash } }, data: { text: null } });
    const there = await tx.brickCorrection.findUnique({ where: key, select: { id: true, text: true, saidAt: true, alsoSaidAt: true, goneAt: true } });
    const also = (input.alsoSaidAt ?? []).map((at) => new Date(at));
    // Said again: these lines say it too, so they go when it is forgotten
    if (there?.text) {
      const more = lines([...there.alsoSaidAt, ...also, new Date(input.saidAt)].filter((at) => at.getTime() !== there.saidAt.getTime()));
      await tx.brickCorrection.update({ where: { id: there.id }, data: { alsoSaidAt: more, updatedAt: new Date() } });
      return { item: shown(there) };
    }
    // Words forgotten before and said anew: the lines from before stay out of the chat
    const data = {
      text: input.text,
      saidAt: new Date(input.saidAt),
      alsoSaidAt: lines(also),
      goneAt: there ? lines([...there.goneAt, there.saidAt, ...there.alsoSaidAt]) : [],
    };
    const row = await tx.brickCorrection.upsert({ where: key, create: { botId: viaBrickId, ownerId, textHash, ...data }, update: data, select });
    // The list goes into every reply, so it holds as many as the list of facts does; the oldest goes first
    const over = await tx.brickCorrection.findMany({ where: { botId: viaBrickId, ownerId, text: { not: null } }, select: { id: true }, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], skip: FACTS_MAX });
    if (over.length > 0) await tx.brickCorrection.updateMany({ where: { id: { in: over.map((one) => one.id) } }, data: { text: null } });
    const old = await tx.brickCorrection.findMany({ where: { botId: viaBrickId, ownerId, text: null }, select: { id: true }, orderBy: { updatedAt: 'desc' }, skip: FORGOTTEN_MAX });
    if (old.length > 0) await tx.brickCorrection.deleteMany({ where: { id: { in: old.map((one) => one.id) } } });
    return { item: shown(row) };
  });
}

/** The owner asked their Brick to forget one in the chat. Null for anyone else. */
export async function forgetCorrectionThroughBrick(viaBrickId: string, userId: string, id: string): Promise<boolean | null> {
  const ownerId = await ownerAskingThrough(viaBrickId, userId);
  return ownerId ? forgetCorrection(viaBrickId, ownerId, id) : null;
}

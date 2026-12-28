import { z } from 'zod';
import { prisma } from '@/lib/db';
import { holdsSecret } from '@/lib/shared-facts';

/**
 * A handover note (universe-ux #145): what a Brick did, learned and left open, that its owner read, ticked and saved before it
 * goes. Only their own session writes one, only they read it, and it holds only the lines they ticked. It points at no Brick by
 * a foreign key on purpose: it outlives the Brick. It goes when they delete it, or with their account.
 */

export const HANDOVER_LINES_MAX = 10;
export const HANDOVER_LINE_MAX_CHARS = 300;
/** How many one person keeps. */
export const HANDOVERS_MAX = 100;

const line = z.string().transform((value) => value.replace(/\s+/g, ' ').trim()).pipe(z.string().min(1).max(HANDOVER_LINE_MAX_CHARS));
const lines = z.array(line).max(HANDOVER_LINES_MAX);
export const handoverSchema = z
  .object({ botId: z.string().min(1).max(200), did: lines, learned: lines, open: lines, goodbye: line.nullish() })
  .strict()
  .refine((note) => note.did.length + note.learned.length + note.open.length > 0 || !!note.goodbye, { message: 'nothing was ticked' });

export interface Handover {
  id: string;
  botId: string;
  name: string;
  characterTextureId: string | null;
  did: string[];
  learned: string[];
  open: string[];
  goodbye: string | null;
  /** The Brick itself is gone for good: only the note is left. */
  gone: boolean;
  savedAt: string;
}

type Row = { id: string; botId: string; name: string; characterTextureId: string | null; note: unknown; updatedAt: Date };

function shown(row: Row, gone: boolean): Handover {
  const note = (row.note ?? {}) as Partial<Pick<Handover, 'did' | 'learned' | 'open' | 'goodbye'>>;
  return { id: row.id, botId: row.botId, name: row.name, characterTextureId: row.characterTextureId, did: note.did ?? [], learned: note.learned ?? [], open: note.open ?? [], goodbye: note.goodbye ?? null, gone, savedAt: row.updatedAt.toISOString() };
}

/** A Brick of theirs that is still there: not removed, and not past its Undo days. */
const stillThere = (now: Date) => ({ OR: [{ goneAt: null }, { goneAt: { gt: now } }] });

export async function listHandovers(ownerId: string, now: Date = new Date()): Promise<Handover[]> {
  const rows = await prisma.brickHandover.findMany({ where: { ownerId }, orderBy: { updatedAt: 'desc' }, take: HANDOVERS_MAX });
  const bots = await prisma.bot.findMany({ where: { id: { in: rows.map((row) => row.botId) }, ...stillThere(now) }, select: { id: true } });
  const there = new Set(bots.map((bot) => bot.id));
  return rows.map((row) => shown(row, !there.has(row.botId)));
}

/** Saves (or saves again) the one note of one of their own Bricks, a deleted one still inside its Undo days included. */
export async function saveHandover(ownerId: string, input: z.infer<typeof handoverSchema>, now: Date = new Date()): Promise<{ handover: Handover } | { refused: 'secret' | 'full' | 'gone' }> {
  const { botId, ...note } = input;
  if ([...note.did, ...note.learned, ...note.open, note.goodbye ?? ''].some((text) => holdsSecret(text))) return { refused: 'secret' };
  const brick = await prisma.bot.findFirst({ where: { id: botId, ownerId, roomId: null, ...stillThere(now) }, select: { name: true, characterTextureId: true } });
  if (!brick) return { refused: 'gone' };
  const key = { ownerId_botId: { ownerId, botId } };
  if (!(await prisma.brickHandover.findUnique({ where: key, select: { id: true } })) && (await prisma.brickHandover.count({ where: { ownerId } })) >= HANDOVERS_MAX) return { refused: 'full' };
  const data = { name: brick.name, characterTextureId: brick.characterTextureId, note: { ...note, goodbye: note.goodbye ?? null } };
  const row = await prisma.brickHandover.upsert({ where: key, create: { ownerId, botId, ...data }, update: data });
  return { handover: shown(row, false) };
}

export async function deleteHandover(ownerId: string, id: string): Promise<boolean> {
  const { count } = await prisma.brickHandover.deleteMany({ where: { id, ownerId } });
  return count > 0;
}

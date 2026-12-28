import { createHash } from 'crypto';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { findInText, blocksSharing } from '@/lib/brick-template-secrets';
import { ownerAskingThrough } from '@/lib/brick-make';

/**
 * Facts a person saved for all their Bricks (universe-ux #135): "Keep answers short", "Lina writes in Arabic and English".
 *
 * The rules, all held here:
 * - A fact is kept only by the person's own tap ("Save for all my Bricks") or edit, from their own session. A bot server
 *   can never write one.
 * - A saved fact is read by the person's own Bricks, in their own direct chat with them. Never for a visitor, a map Brick
 *   or another person's Brick: a bot server gets the list only by naming a Brick of theirs.
 * - Forget drops the words and keeps only their hash, so a night note does not offer the same thing again unasked.
 * - Nothing that looks like a password or a key is kept.
 */

/** The most one fact holds, and the most facts one person keeps: the list goes into every reply of their Bricks. */
export const FACT_MAX_CHARS = 200;
export const FACTS_MAX = 50;
/** The most forgotten facts whose hash is kept; the oldest go first. */
const FORGOTTEN_MAX = 200;

export function cleanFact(raw: string): string {
  return raw.normalize('NFC').replace(/\s+/g, ' ').trim();
}

/** How two facts are told apart: spaces, case and a last full stop do not make a new one. The bot server does the same. */
export function factHash(text: string): string {
  const compared = cleanFact(text).toLowerCase().replace(/[.!؟?]+$/u, '');
  return createHash('sha256').update(compared).digest('hex');
}

const offerId = z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/);
const factText = z.string().max(2000).transform(cleanFact).pipe(z.string().min(1).max(FACT_MAX_CHARS));
export const saveFactSchema = z.object({ text: factText, offerId: offerId.optional() }).strict();
export const editFactSchema = z.object({ text: factText }).strict();

export interface SharedFact {
  id: string;
  text: string;
  /** What it was saved from (a night note, or a correction), so that can show it was saved. */
  offerId: string | null;
  /** When it was saved, ISO. */
  savedAt: string;
}

export interface MySharedFacts {
  facts: SharedFact[];
}

export type FactRefusal = 'secret' | 'full' | 'known' | 'gone';

const select = { id: true, text: true, offerId: true, updatedAt: true } as const;
const shown = (row: { id: string; text: string | null; offerId: string | null; updatedAt: Date }): SharedFact => ({
  id: row.id,
  text: row.text ?? '',
  offerId: row.offerId,
  savedAt: row.updatedAt.toISOString(),
});

async function savedRows(ownerId: string) {
  return prisma.ownerFact.findMany({ where: { ownerId, state: 'saved' }, select, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: FACTS_MAX });
}

export async function listMyFacts(ownerId: string): Promise<MySharedFacts> {
  return { facts: (await savedRows(ownerId)).map(shown) };
}

export const holdsSecret = (text: string) => blocksSharing(findInText(text, 'fact'));

/** One person's writes take turns, so the count of facts is right when two cards are tapped at once. */
const lockOwner = (tx: { $executeRaw: typeof prisma.$executeRaw }, ownerId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`owner-facts:${ownerId}`}, 0))`;

/** "Save for all my Bricks". Saving a fact already saved keeps the one there is. */
export async function saveFact(ownerId: string, input: z.infer<typeof saveFactSchema>): Promise<{ fact: SharedFact } | { refused: 'secret' | 'full' }> {
  if (holdsSecret(input.text)) return { refused: 'secret' };
  const textHash = factHash(input.text);
  return prisma.$transaction(async (tx) => {
    await lockOwner(tx, ownerId);
    const there = await tx.ownerFact.findUnique({ where: { ownerId_textHash: { ownerId, textHash } }, select: { state: true } });
    if (there?.state !== 'saved' && (await tx.ownerFact.count({ where: { ownerId, state: 'saved' } })) >= FACTS_MAX) return { refused: 'full' as const };
    const data = { state: 'saved', text: input.text, offerId: input.offerId ?? null };
    const row = await tx.ownerFact.upsert({
      where: { ownerId_textHash: { ownerId, textHash } },
      create: { ownerId, textHash, ...data },
      update: there?.state === 'saved' ? {} : data,
      select,
    });
    return { fact: shown(row) };
  });
}

export async function editFact(ownerId: string, id: string, text: string): Promise<{ fact: SharedFact } | { refused: 'secret' | 'known' | 'gone' }> {
  if (holdsSecret(text)) return { refused: 'secret' };
  const textHash = factHash(text);
  return prisma.$transaction(async (tx) => {
    await lockOwner(tx, ownerId);
    const mine = await tx.ownerFact.findFirst({ where: { id, ownerId, state: 'saved' }, select: { id: true } });
    if (!mine) return { refused: 'gone' as const };
    const other = await tx.ownerFact.findUnique({ where: { ownerId_textHash: { ownerId, textHash } }, select: { id: true, state: true } });
    if (other && other.id !== id) {
      if (other.state === 'saved') return { refused: 'known' as const };
      // Words forgotten before are overtaken by the person writing them
      await tx.ownerFact.delete({ where: { id: other.id } });
    }
    const row = await tx.ownerFact.update({ where: { id }, data: { text, textHash }, select });
    return { fact: shown(row) };
  });
}

/** Forget. False when it is not there (or not theirs). The words go; their hash stays, so no night note offers them again. */
export async function forgetFact(ownerId: string, id: string): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await lockOwner(tx, ownerId);
    const { count } = await tx.ownerFact.updateMany({ where: { id, ownerId, state: 'saved' }, data: { state: 'declined', text: null } });
    const old = await tx.ownerFact.findMany({ where: { ownerId, state: 'declined' }, select: { id: true }, orderBy: { updatedAt: 'desc' }, skip: FORGOTTEN_MAX });
    if (old.length > 0) await tx.ownerFact.deleteMany({ where: { id: { in: old.map((row) => row.id) } } });
    return count > 0;
  });
}

export interface FactsForBrick {
  facts: { id: string; text: string }[];
  /** The handover note this Brick was started from, when it was (universe-ux #145). */
  startedFrom?: { name: string; did: string[]; learned: string[]; open: string[] };
}

/** The note Brick `botId` was started from, when it is its owner's own. */
async function startedFrom(botId: string, ownerId: string): Promise<FactsForBrick['startedFrom']> {
  const note = (await prisma.bot.findUnique({ where: { id: botId }, select: { startHandover: { select: { ownerId: true, name: true, note: true } } } }))?.startHandover;
  if (!note || note.ownerId !== ownerId) return undefined;
  const lines = (note.note ?? {}) as { did?: string[]; learned?: string[]; open?: string[] };
  return { name: note.name, did: lines.did ?? [], learned: lines.learned ?? [], open: lines.open ?? [] };
}

/**
 * What a Brick may know when it talks to its owner. Null for anyone but the owner of Brick `viaBrickId`, and for a room
 * bot: the same answer as for a Brick that does not exist.
 */
export async function factsForBrick(viaBrickId: string, userId: string): Promise<FactsForBrick | null> {
  const ownerId = await ownerAskingThrough(viaBrickId, userId);
  if (!ownerId) return null;
  const [rows, from] = await Promise.all([savedRows(ownerId), startedFrom(viaBrickId, ownerId)]);
  return { facts: rows.map((row) => ({ id: row.id, text: row.text ?? '' })), ...(from ? { startedFrom: from } : {}) };
}

/** The owner asked their Brick to forget a saved fact. Null for anyone else, as above. */
export async function forgetFactThroughBrick(viaBrickId: string, userId: string, id: string): Promise<boolean | null> {
  const ownerId = await ownerAskingThrough(viaBrickId, userId);
  return ownerId ? forgetFact(ownerId, id) : null;
}

import { Prisma } from '@prisma/client';

/**
 * The notes a Brick leaves after going over its owner's chats at night (universe-ux #135), and dropping them: "forget" means
 * everywhere, so a Forget also drops the notes written from the chats it forgets, and a run still out when the Forget came
 * writes none (see finishRun, through `recordsClearedAt`).
 */

export const NOTES_MAX = 5;
export const NOTE_MAX_CHARS = 200;

export interface NightNote {
  text: string;
  /** save: offers a fact for all their Bricks. open: a question they left open. note: just a note. */
  kind: 'save' | 'open' | 'note';
  fact?: string;
}

export function readNotes(value: unknown): NightNote[] {
  if (!Array.isArray(value)) return [];
  const notes: NightNote[] = [];
  for (const one of value.slice(0, NOTES_MAX)) {
    const { text, kind, fact } = (one ?? {}) as Record<string, unknown>;
    if (typeof text !== 'string' || !text || (kind !== 'save' && kind !== 'open' && kind !== 'note')) continue;
    notes.push({ text, kind, ...(kind === 'save' && typeof fact === 'string' && fact ? { fact } : {}) });
  }
  return notes;
}

/**
 * Drops the notes for Brick `botId`: of these people (by any id they go by), or of everyone. Runs in the transaction of the
 * Forget it belongs to. The item first: a run reporting now holds it (finishRun), so either this waits for its notes and drops
 * them, or the report waits for this and writes none.
 */
export async function dropNightNotes(tx: Prisma.TransactionClient, botId: string, people: readonly string[] | 'everyone'): Promise<void> {
  const owner = people === 'everyone' ? {} : { owner: { OR: [{ uuid: { in: [...people] } }, { id: { in: [...people] } }, { email: { in: [...people] } }] } };
  const item = { botId, kind: 'dream', ...owner };
  await tx.brickItem.updateMany({ where: item, data: { recordsClearedAt: new Date() } });
  await tx.brickItemRun.updateMany({ where: { item }, data: { notes: Prisma.DbNull } });
}

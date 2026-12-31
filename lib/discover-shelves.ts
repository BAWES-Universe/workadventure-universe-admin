import { Prisma, type DiscoverShelf } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';

/**
 * Discover shelves (10 Dec 2026, listing core; agreed in discover-review-agreed-v2-1 section 3).
 *
 * A shelf is a record with a stable id and slug, a label in each language and safe aliases. A shelf never changes who can see an item: it
 * only says where a listed item sits. Each item has ONE primary shelf. Who wins: an admin lock (explicit, shown with who set it) beats the
 * maker's choice, which beats the automatic one. "Use automatic choice" resets the maker's answer; "None (New only)" is an answer of its
 * own, different from "not answered". Renaming or translating a shelf changes its label and nothing else. A retired shelf is never
 * deleted: the items that pointed at it show in New until someone moves them on purpose.
 */

export class DiscoverError extends Error {
  constructor(public code: string, public status: 400 | 403 | 404 | 409 | 422 | 429, message: string) {
    super(message);
  }
}

type Db = Prisma.TransactionClient | typeof prisma;

export const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_ALIASES = 20;

const label = z.string().trim().min(1, 'A label is needed').max(80);
const alias = z.string().trim().min(1).max(40);

export const newShelfSchema = z
  .object({
    slug: z.string().trim().min(1).max(60).regex(SLUG, 'Lowercase letters, digits and dashes only'),
    labelEn: label,
    labelAr: label,
    aliases: z.array(alias).max(MAX_ALIASES).default([]),
    order: z.number().int().min(0).max(10_000).default(0),
    artifactsOnly: z.boolean().default(false),
  })
  .strict();

/** What an edit may change. The slug is not here on purpose: it never changes. */
export const shelfEditSchema = z
  .object({
    labelEn: label.optional(),
    labelAr: label.optional(),
    aliases: z.array(alias).max(MAX_ALIASES).optional(),
    order: z.number().int().min(0).max(10_000).optional(),
  })
  .strict()
  .refine((edit) => Object.keys(edit).length > 0, { message: 'Nothing to change' });

/** An alias in one fixed form, so "Game" and " game " are one alias. */
export const normalizeAlias = (value: string): string => value.trim().replace(/\s+/g, ' ').toLocaleLowerCase('en');

export interface ShelfView {
  id: string;
  slug: string;
  label: { en: string; ar: string };
  aliases: string[];
  order: number;
  /** Only artifacts may sit on it (Games: playable games, never templates for making games). */
  artifactsOnly: boolean;
  retired: boolean;
}

export const shelfView = (shelf: DiscoverShelf): ShelfView => ({
  id: shelf.id,
  slug: shelf.slug,
  label: { en: shelf.labelEn, ar: shelf.labelAr },
  aliases: shelf.aliases,
  order: shelf.order,
  artifactsOnly: shelf.artifactsOnly,
  retired: shelf.retiredAt !== null,
});

export async function listShelves(options: { includeRetired?: boolean } = {}, db: Db = prisma): Promise<ShelfView[]> {
  const shelves = await db.discoverShelf.findMany({
    where: options.includeRetired ? {} : { retiredAt: null },
    orderBy: [{ order: 'asc' }, { slug: 'asc' }],
  });
  return shelves.map(shelfView);
}

/** An alias may point at one shelf only, and may not be another shelf's slug: the same word must never lead to two places. */
async function checkAliases(db: Db, aliases: string[], own: { id?: string; slug?: string }): Promise<string[]> {
  const clean = [...new Set(aliases.map(normalizeAlias).filter(Boolean))];
  if (clean.length === 0) return [];
  const others = await db.discoverShelf.findMany({ where: own.id ? { id: { not: own.id } } : {}, select: { slug: true, aliases: true } });
  const taken = new Set(others.flatMap((shelf) => [shelf.slug, ...shelf.aliases.map(normalizeAlias)]));
  // An alias equal to the shelf's own slug leads to the same place, so it is allowed (the seeded shelves have one)
  const clash = clean.find((one) => taken.has(one));
  if (clash) throw new DiscoverError('alias_taken', 409, 'Another shelf already uses that word.');
  return clean;
}

export async function createShelf(input: z.input<typeof newShelfSchema>, actorId: string | null): Promise<ShelfView> {
  const data = newShelfSchema.parse(input);
  return prisma.$transaction(async (tx) => {
    // One at a time, so two new shelves cannot both take the same word
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('discover:shelves'))`;
    if (await tx.discoverShelf.findUnique({ where: { slug: data.slug }, select: { id: true } })) throw new DiscoverError('slug_taken', 409, 'A shelf with that name already exists.');
    // The new name must not be a word another shelf already answers to: one word, one place
    const holders = await tx.discoverShelf.findMany({ select: { aliases: true } });
    if (holders.some((shelf) => shelf.aliases.map(normalizeAlias).includes(normalizeAlias(data.slug)))) throw new DiscoverError('slug_taken', 409, 'Another shelf already uses that word.');
    const aliases = await checkAliases(tx, data.aliases, { slug: data.slug });
    const made = await tx.discoverShelf.create({ data: { slug: data.slug, labelEn: data.labelEn, labelAr: data.labelAr, aliases, order: data.order, artifactsOnly: data.artifactsOnly } });
    await tx.discoverEvent.create({ data: { kind: 'shelf_record', actorId, data: { shelfId: made.id, change: 'created' } } });
    return shelfView(made);
  });
}

/** Labels, aliases and order only. Nothing about any item changes, and no model is called. */
export async function updateShelf(id: string, input: z.input<typeof shelfEditSchema>, actorId: string | null): Promise<ShelfView> {
  const edit = shelfEditSchema.parse(input);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('discover:shelves'))`;
    const shelf = await tx.discoverShelf.findUnique({ where: { id } });
    if (!shelf) throw new DiscoverError('shelf_not_found', 404, 'No such shelf.');
    const aliases = edit.aliases ? await checkAliases(tx, edit.aliases, { id, slug: shelf.slug }) : undefined;
    const saved = await tx.discoverShelf.update({
      where: { id },
      data: { ...(edit.labelEn !== undefined ? { labelEn: edit.labelEn } : {}), ...(edit.labelAr !== undefined ? { labelAr: edit.labelAr } : {}), ...(aliases ? { aliases } : {}), ...(edit.order !== undefined ? { order: edit.order } : {}) },
    });
    await tx.discoverEvent.create({ data: { kind: 'shelf_record', actorId, data: { shelfId: id, change: 'edited', fields: Object.keys(edit) } } });
    return shelfView(saved);
  });
}

/**
 * Retiring a shelf: it leaves the lists, and the items whose chosen shelf it was show in New (nothing is moved for them: remapping is a step
 * somebody takes on purpose). Asked twice, the second answer is the same. The shelf stays, so every choice that names it stays valid.
 */
export async function retireShelf(id: string, actorId: string | null, now: Date = new Date()): Promise<ShelfView> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('discover:shelves'))`;
    const shelf = await tx.discoverShelf.findUnique({ where: { id } });
    if (!shelf) throw new DiscoverError('shelf_not_found', 404, 'No such shelf.');
    if (shelf.retiredAt) return shelfView(shelf);
    const retired = await tx.discoverShelf.update({ where: { id }, data: { retiredAt: now } });
    await tx.discoverEvent.create({ data: { kind: 'shelf_record', actorId, data: { shelfId: id, change: 'retired' } } });
    return shelfView(retired);
  });
}

// ---- Who wins ------------------------------------------------------------------------------------------------------

export type ChoiceState = 'unanswered' | 'shelf' | 'none';

/** What an item says about its shelf, as the columns hold it. */
export interface ShelfFacts {
  shelfAutoId: string | null;
  makerShelfState: string;
  makerShelfId: string | null;
  lockState: string;
  lockShelfId: string | null;
}

export type ShelfSource = 'lock' | 'maker' | 'auto' | null;

/**
 * The shelf an item sits on: the lock if there is one, else the maker's answer if there is one, else the automatic suggestion. "None"
 * is an answer: it ends the search with no shelf (New only), it does not fall through to a lower level. A shelf that is retired counts as
 * no shelf: the item shows in New. `source` says which level decided, for "set by <person>" and for the maker's own screen.
 */
export function resolveShelf(facts: ShelfFacts, retired: ReadonlySet<string> = new Set()): { shelfId: string | null; source: ShelfSource } {
  let source: ShelfSource;
  let shelfId: string | null;
  if (facts.lockState !== 'unlocked') {
    source = 'lock';
    shelfId = facts.lockState === 'shelf' ? facts.lockShelfId : null;
  } else if (facts.makerShelfState !== 'unanswered') {
    source = 'maker';
    shelfId = facts.makerShelfState === 'shelf' ? facts.makerShelfId : null;
  } else {
    source = facts.shelfAutoId ? 'auto' : null;
    shelfId = facts.shelfAutoId;
  }
  if (shelfId && retired.has(shelfId)) return { shelfId: null, source };
  return { shelfId, source };
}

/** The same rule as `resolveShelf`, written in SQL for lists. Keep the two together: the tests compare them. */
export const CHOSEN_SHELF_SQL = Prisma.sql`(CASE
  WHEN i."lock_state" <> 'unlocked' THEN i."lock_shelf_id"
  WHEN i."maker_shelf_state" <> 'unanswered' THEN i."maker_shelf_id"
  ELSE i."shelf_auto_id" END)`;

/** What an item says about its second category, as the columns hold it. */
export interface SecondFacts {
  secondAutoId: string | null;
  makerSecondState: string;
  makerSecondId: string | null;
}

/**
 * The optional second category: the maker's answer if there is one, else the automatic suggestion. It only ever sits beside a main one
 * (`main`, as `resolveShelf` answered), never repeats it, and a retired one counts as none. A lock is about the main category only.
 */
export function resolveSecond(facts: SecondFacts, main: string | null, retired: ReadonlySet<string> = new Set()): { shelfId: string | null; source: 'maker' | 'auto' | null } {
  const answered = facts.makerSecondState !== 'unanswered';
  const source = answered ? 'maker' : facts.secondAutoId ? 'auto' : null;
  const shelfId = answered ? (facts.makerSecondState === 'shelf' ? facts.makerSecondId : null) : facts.secondAutoId;
  return { shelfId: main && shelfId && shelfId !== main && !retired.has(shelfId) ? shelfId : null, source };
}

/** The same rule for lists, before the two "not the main one, not retired" tests the join makes. */
export const CHOSEN_SECOND_SQL = Prisma.sql`(CASE
  WHEN i."maker_second_state" <> 'unanswered' THEN i."maker_second_id"
  ELSE i."second_auto_id" END)`;

/** The maker's tags once they have answered, else the automatic ones. */
export const CHOSEN_TAGS_SQL = Prisma.sql`(CASE WHEN i."tags_by_maker" THEN i."maker_tags" ELSE i."auto_tags" END)`;

/** A shelf the maker may pick: it exists and is not retired. */
export async function activeShelf(db: Db, id: string): Promise<DiscoverShelf> {
  const shelf = await db.discoverShelf.findUnique({ where: { id } });
  if (!shelf || shelf.retiredAt) throw new DiscoverError('shelf_not_found', 404, 'No such shelf.');
  return shelf;
}

/** Brick templates never sit on a shelf that is for artifacts only (Games). */
export function assertShelfFits(shelf: Pick<DiscoverShelf, 'artifactsOnly'>, kind: 'artifact' | 'brick_template'): void {
  if (shelf.artifactsOnly && kind !== 'artifact') throw new DiscoverError('shelf_not_for_templates', 422, 'That shelf is for artifacts only.');
}

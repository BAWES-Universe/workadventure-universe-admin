/**
 * A few items on one page (item 46). The owner names each item and its price; the page may show them but cannot change them. A buyer picks
 * how many of each, Universe adds the total up, and the order keeps its own lines, so a later price change never rewrites a sale.
 * The bounds here are sizes of the fields, not limits on use.
 */

export const ITEMS_MOST = 50;
export const ITEM_NAME_CHARS = 60;
export const QTY_MOST = 999;
/** What a note and a way to reach someone may hold (the columns' own sizes). */
export const NOTE_CHARS = 500;
export const CONTACT_CHARS = 200;
export const BUYER_NAME_CHARS = 80;
/** A seller's first sale is number 1001. */
export const FIRST_SALE_NUMBER = 1001;

/** The most a single order can be, in the currency's smallest units: well inside a 32-bit number. */
export const LARGEST_MINOR = 2_000_000_000;

export interface PageItem {
  id: string;
  name: string;
  amountMinor: number;
  soldOut: boolean;
}

export interface OrderLine {
  id: string;
  name: string;
  qty: number;
  unitMinor: number;
}

export interface Picked {
  id: string;
  qty: number;
}

/** Words a person typed, as they are kept: no control or direction characters, trimmed, cut to the column; null when nothing is left. */
export const cleanWords = (text: string | undefined | null, max: number): string | null =>
  (text ?? '')
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .trim()
    .slice(0, max)
    .trim() || null;

const whole = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isItem = (value: unknown): value is PageItem => {
  const item = value as PageItem | null;
  return !!item && typeof item.id === 'string' && typeof item.name === 'string' && whole(item.amountMinor) && typeof item.soldOut === 'boolean';
};
const isLine = (value: unknown): value is OrderLine => {
  const line = value as OrderLine | null;
  return !!line && typeof line.id === 'string' && typeof line.name === 'string' && whole(line.qty) && whole(line.unitMinor);
};

/** A job's saved items; null for a page with one price. */
export const itemsOf = (value: unknown): PageItem[] | null => (Array.isArray(value) && value.length > 0 && value.every(isItem) ? value : null);
/** An order's saved lines; null for an order of a page with one price. */
export const linesOf = (value: unknown): OrderLine[] | null => (Array.isArray(value) && value.length > 0 && value.every(isLine) ? value : null);

/**
 * An id for an item the page has not had. Never counted up from the items there are now: a removed item's number would be given again, and
 * a basket made before the change would buy the new item.
 */
const newId = (): string => `i${globalThis.crypto.randomUUID().slice(0, 8)}`;

/**
 * The items the owner asked for, ready to save. An item of the same name as one the page already has keeps its id and whether it is sold
 * out, so setting a price again does not put a sold-out item back on sale.
 */
export function newItems(input: { name: string; amount: unknown }[], before: PageItem[] | null, toMinor: (amount: unknown) => number | null): PageItem[] | { message: string } {
  if (input.length === 0 || input.length > ITEMS_MOST) return { message: `A page can list between 1 and ${ITEMS_MOST} items` };
  const kept = new Map((before ?? []).map((item) => [item.name.toLowerCase(), item]));
  const seen = new Set<string>();
  const items: PageItem[] = [];
  for (const one of input) {
    const name = cleanWords(one.name, ITEM_NAME_CHARS);
    if (!name) return { message: 'Every item needs a name' };
    if (seen.has(name.toLowerCase())) return { message: `Two items are called ${name}` };
    seen.add(name.toLowerCase());
    const amountMinor = toMinor(one.amount);
    if (amountMinor === null) return { message: `The price of ${name} must be more than zero, with no more decimals than the currency has` };
    const old = kept.get(name.toLowerCase());
    items.push({ id: old?.id ?? newId(), name, amountMinor, soldOut: old?.soldOut ?? false });
  }
  return items;
}

/** The lines and total of what a buyer picked, at the owner's prices; 'sold_out' or 'bad' when it cannot be an order. */
export function basketLines(items: PageItem[], picked: Picked[]): { lines: OrderLine[]; total: number } | 'sold_out' | 'bad' {
  if (picked.length === 0 || picked.length > ITEMS_MOST || new Set(picked.map((one) => one.id)).size !== picked.length) return 'bad';
  const lines: OrderLine[] = [];
  let total = 0;
  for (const one of picked) {
    const item = items.find((candidate) => candidate.id === one.id);
    if (!item || !whole(one.qty) || one.qty > QTY_MOST) return 'bad';
    if (item.soldOut) return 'sold_out';
    lines.push({ id: item.id, name: item.name, qty: one.qty, unitMinor: item.amountMinor });
    total += item.amountMinor * one.qty;
  }
  return total <= LARGEST_MINOR ? { lines, total } : 'bad';
}

/** Whether every line of an order still stands at the price it was made with. */
export const linesStand = (items: PageItem[] | null, lines: OrderLine[]): boolean => !!items && lines.every((line) => items.some((item) => item.id === line.id && item.amountMinor === line.unitMinor));

/**
 * The price of extra usage or credit that is to be billed. It is what the admin typed, in US dollars, kept in cents. Nothing suggests,
 * defaults or works one out, and no AI writes it: people are shown the saved figure as fixed text.
 */

/** A million dollars: far past any real bill, and a typing slip is refused rather than saved. */
export const MAX_PRICE_CENTS = 100_000_000;

export const isPriceCents = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= MAX_PRICE_CENTS;

/** "20" or "19.99" as typed, in cents; null for anything that is not a price. */
export function centsOfPrice(text: string): number | null {
  const match = /^\$?\s*(\d{1,9})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return isPriceCents(cents) ? cents : null;
}

/** "$20" or "$19.99": the same words in chat, on the Usage page and in Orbit. */
export function priceText(cents: number): string {
  const digits = cents % 100 === 0 ? 0 : 2;
  return `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

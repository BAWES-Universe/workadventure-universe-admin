/**
 * Limits on writing to people you don't know yet: what each is called, the value it starts with and which values can be
 * saved. No database here, so Orbit's page reads the same values the server does. Saving and reading: lib/contact-limits.ts.
 */
export interface ContactLimits {
  /**
   * A universe with more members than this doesn't let its members write to each other directly: they send a request first,
   * like strangers. Null until a super admin sets a size, and then members of every universe write directly.
   */
  bigUniverse: number | null;
  /** Requests one person can have waiting for an answer, the ones of the last day included. */
  requestsWaiting: number;
  /** How often one person can send another a first message: taking it back to write it better counts. */
  asksPerPerson: number;
  /** The longest a first message can be, in characters. */
  requestCharacters: number;
}

export const CONTACT_LIMITS_START: ContactLimits = { bigUniverse: null, requestsWaiting: 50, asksPerPerson: 3, requestCharacters: 300 };

export interface Range {
  min: number;
  max: number;
}
export const CONTACT_RANGES: Record<keyof ContactLimits, Range> = {
  bigUniverse: { min: 2, max: 10_000_000 },
  requestsWaiting: { min: 1, max: 1_000 },
  asksPerPerson: { min: 1, max: 100 },
  requestCharacters: { min: 20, max: 2_000 },
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isLimit = (key: string): key is keyof ContactLimits => Object.prototype.hasOwnProperty.call(CONTACT_RANGES, key);
/** `bigUniverse` alone may be left empty. */
const fits = (key: keyof ContactLimits, value: unknown): boolean =>
  value === null
    ? key === 'bigUniverse'
    : typeof value === 'number' && Number.isInteger(value) && value >= CONTACT_RANGES[key].min && value <= CONTACT_RANGES[key].max;

/** The saved limits read back: each value that is there and fits, the one it starts with for the rest. */
export function readContactLimits(saved: unknown): ContactLimits {
  if (!isRecord(saved)) return CONTACT_LIMITS_START;
  const kept = Object.entries(saved).filter(([key, value]) => isLimit(key) && fits(key, value));
  return { ...CONTACT_LIMITS_START, ...Object.fromEntries(kept) };
}

export type Checked = { ok: true; value: Partial<ContactLimits> } | { ok: false; error: string };

/** A change: only the limits' own names, each a whole number inside its range. Says which one is wrong. */
export function checkContactLimits(input: unknown): Checked {
  if (!isRecord(input)) return { ok: false, error: 'Expected an object' };
  for (const [key, value] of Object.entries(input)) {
    if (!isLimit(key)) return { ok: false, error: `Unknown limit: ${key}` };
    if (fits(key, value)) continue;
    const { min, max } = CONTACT_RANGES[key];
    return { ok: false, error: `${key} must be a whole number from ${min.toLocaleString('en')} to ${max.toLocaleString('en')}` };
  }
  return { ok: true, value: input };
}

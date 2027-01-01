/**
 * The words and shapes of an App a super admin adds on the Apps page, with no database in them so the server and the page read the same
 * ones. Money is in millionths of a dollar ("micros").
 */

/** How people use it: they sign in on its page, they add their own key, or Universe's key is used and they pay per use. */
export const ADDED_ACCESS = ['signin', 'own_key', 'universe'] as const;
export type AddedAccess = (typeof ADDED_ACCESS)[number];
export const isAddedAccess = (value: unknown): value is AddedAccess => typeof value === 'string' && (ADDED_ACCESS as readonly string[]).includes(value);

/** One thing a `universe` App can do, as it was when the super admin last saved it, and what each use costs the person. */
export interface AddedAction {
  /** Existing actions keep the name a person confirmed. New actions use the full generated App key. */
  nameVersion?: 1 | 2;
  name: string;
  title: string;
  description: string | null;
  inputSchema: Record<string, unknown>;
  /** The App's own words about what the action does (read only, destructive…), used to sort it under a heading. */
  annotations?: Record<string, unknown>;
  priceMicros: number;
}

/** The most one use may cost: a slip of the finger (a price typed in cents) is refused, not saved. */
export const MAX_PRICE_MICROS = 100_000_000;
export const MAX_ACTIONS = 100;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export const isPrice = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_PRICE_MICROS;

/** The stored actions, read strictly: one without a whole price is left out, so it is never offered or run. */
export function readActions(value: unknown): AddedAction[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): AddedAction[] => {
    if (!isRecord(item) || typeof item.name !== 'string' || !item.name || !isPrice(item.priceMicros) || !isRecord(item.inputSchema)) return [];
    return [
      {
        name: item.name,
        nameVersion: item.nameVersion === 2 ? 2 : 1,
        title: typeof item.title === 'string' && item.title ? item.title : item.name,
        description: typeof item.description === 'string' ? item.description : null,
        inputSchema: item.inputSchema,
        ...(isRecord(item.annotations) ? { annotations: item.annotations } : {}),
        priceMicros: item.priceMicros,
      },
    ];
  });
}

/** The longest name a model provider takes for a tool. */
const MAX_TOOL_NAME = 64;

/** A short mark that tells apart two names that would otherwise be written the same. */
function mark(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36);
}

/**
 * The name a Brick knows an action by: the App's own name in front of it. Two Apps that do the same thing often call it the same
 * (two music makers both have `make_song`), and a Brick keeps one tool of each name, so without this the second App would never be
 * offered. Always in front, so adding another App never renames this one's actions (a yes given to one stays with it).
 */
export function offeredName(key: string, tool: string, version: 1 | 2 = 2): string {
  // Generated keys have at most 40 letters/digits plus a uniqueness suffix. Keep both inside the 64 character limit.
  const normalized = key.replace(/^ours-/, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'app';
  const app = version === 1 ? normalized.slice(0, 24) : normalized;
  const safe = tool.replace(/[^a-zA-Z0-9_-]/g, '_');
  const full = `${app}_${safe}`;
  if (safe === tool && full.length <= MAX_TOOL_NAME) return full;
  const end = `_${mark(tool)}`;
  return `${full.slice(0, MAX_TOOL_NAME - end.length)}${end}`;
}

/** Includes the case where a short literal tool name is another tool's normalized name and mark. */
export function distinctOffers(key: string, actions: readonly AddedAction[]): boolean {
  return new Set(actions.map((action) => offeredName(key, action.name, action.nameVersion))).size === actions.length;
}

/** "$0.40", "$0.007", "$12". */
export function dollars(micros: number): string {
  const fixed = (micros / 1_000_000).toFixed(6).replace(/0+$/, '');
  const [whole, cents = ''] = fixed.split('.');
  return `$${whole}${cents ? `.${cents.padEnd(2, '0')}` : ''}`;
}

/** The name of an action as the person sees it on its card and its App's page: a paid one says what a use costs. */
export const pricedTitle = (action: Pick<AddedAction, 'title' | 'priceMicros'>): string => (action.priceMicros > 0 ? `${action.title} · ${dollars(action.priceMicros)} a use` : action.title);

/** What the Brick reads about an action: a paid one says what it costs and from what. */
export function pricedDescription(action: Pick<AddedAction, 'description' | 'priceMicros'>): string | undefined {
  if (action.priceMicros === 0) return action.description ?? undefined;
  const cost = `Costs ${dollars(action.priceMicros)} a use from the person’s Instant Apps credit, charged only when it works.`;
  return action.description ? `${action.description}\n${cost}` : cost;
}

/**
 * The address a connection to a `universe` App holds. It is not a way in: the real address and Universe's key stay in the App's entry, and
 * every message goes through Orbit (POST /api/ready-made/link). The `.invalid` ending can never be called.
 */
export const addedConnectionAddress = (key: string): string => `https://added.universe.invalid/${key}`;

import { withoutProvider } from '@/lib/app-actions/sort';
import { groupsOf } from '@/lib/provider-apps/groups';
import { isAppKey } from '@/lib/provider-apps/key';

/**
 * One App of the provider's list, made into the row Orbit keeps. Pure: no database, no provider call, so a refresh and its tests read
 * the same rules.
 */

export type Connect = 'none' | 'signIn' | 'key' | 'setup';

/** How good a way to connect is: lower is easier for a person. */
export const CONNECT_RANK: Record<Connect, number> = { none: 0, signIn: 1, key: 2, setup: 3 };

/** The one host the provider's logos are on. A logo anywhere else is not used (the game never reaches the provider's host: Orbit serves it). */
export const LOGO_HOST = 'logos.composio.dev';

/**
 * The provider's own App about itself (its tools for finding and managing other tools). It is not an App for people: it would show the
 * provider's name, and give a Brick a way around the lists Universe keeps. It is left out of the cache.
 */
export const PROVIDER_OWN_APP = 'composio';

const BLURB_MAX = 300;
const NAME_MAX = 255;

export interface AppRowValues {
  key: string;
  name: string;
  nameKey: string;
  slugKey: string;
  blurb: string;
  categories: string[];
  groups: string[];
  connect: Connect;
  authSchemes: string[];
  logoUrl: string | null;
  actionsCount: number;
  providerOrder: number;
  /** The provider named it "... MCP" (used only to prefer the other one of two with one name). */
  mcpName: boolean;
}

// Control characters (NUL above all, which the database refuses in text) never come from a real name or description: they are taken out of
// every text the provider sends, so one bad App never fails the save of the whole list. Tabs and line breaks are tidied as spaces later.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
// Half of a character on its own (a UTF-16 surrogate with no partner, as a cut made elsewhere can leave): the database refuses it in the
// list's JSON, which would fail the save of every App with it. It becomes the replacement character (U+FFFD), here, before any key, name
// key or cut is made from the text. A whole pair (an emoji) is kept as it is.
const LONE_HALF = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/** Text the provider sent, made safe to keep: control characters out, a lone half of a character replaced. Anything that is not text is ''. */
const str = (value: unknown): string => (typeof value === 'string' ? value.replace(CONTROL, '').replace(LONE_HALF, '\uFFFD') : '');
/** The largest count the database keeps (a 4-byte integer): a count past it is not a real one. */
const INT_MAX = 2_147_483_647;
/** At most `max` characters, never cutting one in half (an emoji is two UTF-16 units). */
const codePoints = (text: string, max: number): string => (text.length <= max ? text : Array.from(text).slice(0, max).join(''));
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The name as people see it: a trailing " MCP" / " Mcp" is dropped, and spaces are tidied. */
export function cleanName(raw: string): string {
  const tidy = raw.replace(/\s+/g, ' ').trim();
  const cut = tidy.replace(/\s+mcp$/i, '').trim();
  return codePoints(cut || tidy, NAME_MAX);
}

/** The whole name in lower case, without accents: two Apps are one name only when all of it is the same (lib/provider-apps/values duplicatesOf). */
export function fullNameKeyOf(name: string): string {
  return name.normalize('NFKC').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC');
}

/** The name in lower case, without accents, cut to 60 characters: the same key an ask for an App by name is matched on (lib/app-demand.ts). */
export function nameKeyOf(name: string): string {
  return Array.from(fullNameKeyOf(name)).slice(0, 60).join('');
}

export const slugKeyOf = (key: string): string => key.replace(/[^a-z0-9]+/g, '');

/** The description for a card: the provider's words, its own name taken out, tidied, at most 300 characters (cut at a word, with an ellipsis). */
export function cleanBlurb(raw: string): string {
  const text = withoutProvider(raw).replace(/\s+/g, ' ').trim();
  if (Array.from(text).length <= BLURB_MAX) return text;
  const cut = codePoints(text, BLURB_MAX - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > BLURB_MAX * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, '')}…`;
}

/** The key scheme a person's own key goes through, when the App has one: an API key first, then a bearer token, then a username and password. */
export function keySchemeOf(authSchemes: readonly string[]): 'API_KEY' | 'BEARER_TOKEN' | 'BASIC' | null {
  for (const scheme of ['API_KEY', 'BEARER_TOKEN', 'BASIC'] as const) if (authSchemes.includes(scheme)) return scheme;
  return null;
}

/**
 * How a person connects an App: nothing needed; one tap (the provider's own sign-in setup, or a self-registering one: the live check of
 * 2 Dec 2026 showed the provider makes a setup for a self-registering App with no credentials at all); the person's own key; or a
 * one-time setup by a super admin (a developer app's client id and secret).
 */
export function connectOf(item: { noAuth: boolean; managed: readonly string[]; authSchemes: readonly string[] }): Connect {
  if (item.noAuth) return 'none';
  if (item.managed.length > 0) return 'signIn';
  if (item.authSchemes.includes('DCR_OAUTH')) return 'signIn';
  if (keySchemeOf(item.authSchemes)) return 'key';
  return 'setup';
}

/**
 * What a super admin's own sign-in setup (an auth config id) makes of an App's way to connect: a one-tap sign-in, or still a key for an App
 * that is a key App. An App that needs no sign-in stays one whatever is set: it has no sign-in setup at the provider to use, and starting one fails.
 */
export const effectiveConnect = (base: string, hasAuthConfig: boolean): Connect => (hasAuthConfig && base !== 'key' && base !== 'none' ? 'signIn' : (base as Connect));

/** One App of the provider's list as a row, or null when it is not one Orbit can use (no usable key). `index` is its place in the provider's own order. */
export function rowFrom(raw: unknown, index: number): AppRowValues | null {
  if (!isObject(raw)) return null;
  const key = str(raw.slug).toLowerCase();
  if (!isAppKey(key) || key === PROVIDER_OWN_APP) return null;
  const meta = isObject(raw.meta) ? raw.meta : {};
  const rawName = str(raw.name).trim() || str(raw.app).trim() || key;
  const name = cleanName(rawName);
  const categories = [
    ...new Set(
      (Array.isArray(meta.categories) ? meta.categories : [])
        .map((category) => (isObject(category) ? str(category.name) : str(category)))
        .map((category) => category.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  const authSchemes = (Array.isArray(raw.auth_schemes) ? raw.auth_schemes : []).map(str).filter(Boolean);
  const managed = (Array.isArray(raw.composio_managed_auth_schemes) ? raw.composio_managed_auth_schemes : []).map(str).filter(Boolean);
  const logo = str(meta.logo);
  let logoUrl: string | null = null;
  try {
    const url = new URL(logo);
    // The address as it is written down (what is stored and later fetched) is the one measured, not the one the provider sent
    const written = url.toString();
    if (url.protocol === 'https:' && url.hostname === LOGO_HOST && !url.username && !url.password && !url.port && written.length <= 500) logoUrl = written;
  } catch {
    // Not a link: no logo
  }
  const tools = typeof meta.tools_count === 'number' && Number.isFinite(meta.tools_count) && meta.tools_count >= 0 && meta.tools_count <= INT_MAX ? Math.trunc(meta.tools_count) : 0;
  return {
    key,
    name,
    nameKey: nameKeyOf(name),
    slugKey: slugKeyOf(key).slice(0, 60),
    blurb: cleanBlurb(str(meta.description)),
    categories,
    groups: groupsOf(categories),
    connect: connectOf({ noAuth: raw.no_auth === true, managed, authSchemes }),
    authSchemes,
    logoUrl,
    actionsCount: tools,
    providerOrder: index,
    mcpName: /\s+mcp$/i.test(rawName.trim()) || /(^|_)mcp$/.test(key),
  };
}

/**
 * Two Apps with one cleaned name show once. The one shown has the better way to connect (none, then one tap, then a key, then setup),
 * then the one that is not an "MCP" one, then the earlier in the provider's order. Returns, for each App that is NOT shown, the key of the one
 * that is. Keys never change: the hidden one still works by its key.
 */
export function duplicatesOf(rows: readonly { key: string; nameKey: string; connect: string; mcpName: boolean; providerOrder: number; missing?: boolean }[]): Map<string, string> {
  const byName = new Map<string, typeof rows[number][]>();
  for (const row of rows) {
    const list = byName.get(row.nameKey);
    if (list) list.push(row);
    else byName.set(row.nameKey, [row]);
  }
  const hidden = new Map<string, string>();
  for (const list of byName.values()) {
    if (list.length < 2) continue;
    const ordered = [...list].sort(
      (a, b) =>
        // One the provider's list still holds is shown before one it dropped (whose kind and place are as they were when it was last seen)
        Number(a.missing === true) - Number(b.missing === true) ||
        (CONNECT_RANK[a.connect as Connect] ?? 9) - (CONNECT_RANK[b.connect as Connect] ?? 9) ||
        Number(a.mcpName) - Number(b.mcpName) ||
        a.providerOrder - b.providerOrder ||
        a.key.localeCompare(b.key),
    );
    for (const loser of ordered.slice(1)) hidden.set(loser.key, ordered[0].key);
  }
  return hidden;
}

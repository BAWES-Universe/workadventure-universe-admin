/**
 * Which header a custom App's key is sent under. Pure, so the pages, the routes and the Test read the same rule.
 *
 * Services do not agree on a name. X-API-Key is what Universe has always sent; Google's APIs (Stitch among them) never read it and
 * take X-Goog-Api-Key, so a key for one of their addresses goes there unless the person chose a name.
 */

export const DEFAULT_KEY_HEADER = 'X-API-Key';
export const GOOGLE_KEY_HEADER = 'X-Goog-Api-Key';
export const MAX_KEY_HEADER_LENGTH = 100;

export function isGoogleApi(serverUrl: string): boolean {
  try {
    const host = new URL(serverUrl).hostname.toLowerCase().replace(/\.$/, '');
    return host === 'googleapis.com' || host.endsWith('.googleapis.com');
  } catch {
    return false;
  }
}

/** The name a key goes under by itself at this address. */
export const suggestedKeyHeader = (serverUrl: string): string => (isGoogleApi(serverUrl) ? GOOGLE_KEY_HEADER : DEFAULT_KEY_HEADER);

/** The name this App's key is sent under: the one saved with it, else the address's own. */
export const keyHeaderFor = (serverUrl: string, saved?: string | null): string => saved?.trim() || suggestedKeyHeader(serverUrl);

/**
 * Whether an extra header goes where the saved key or sign-in would, so that one is never what is sent: whatever the App accepts or
 * refuses then is the header. The game's bot server reads the same rule.
 */
export function headerStandsIn(app: { serverUrl: string; authType: string; headers?: unknown; keyHeader?: string | null }): boolean {
  if (app.authType === 'none') return false;
  const own = (app.authType === 'api-key' ? keyHeaderFor(app.serverUrl, app.keyHeader) : 'Authorization').toLowerCase();
  return Object.keys((app.headers as Record<string, string> | null | undefined) ?? {}).some((name) => name.toLowerCase() === own);
}

/** A header name is letters, digits and the punctuation of RFC 9110 tokens. */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Names that carry the request itself, a browser's session, or a proxy's sign-in: a key is never put there. */
const NOT_FOR_A_KEY = new Set([
  // accept-encoding: the request sets its own (lib/mcp/outbound-guard.ts), so a key put there would never be sent
  'accept', 'accept-encoding', 'connection', 'content-encoding', 'content-length', 'content-type', 'cookie', 'set-cookie', 'expect', 'host', 'keep-alive',
  'mcp-protocol-version', 'mcp-session-id', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
  // Setting it on a set of headers changes the set itself and adds no header
  '__proto__',
]);

/** What is wrong with a header name a person typed, in plain words, or null when a key can go there. */
export function keyHeaderProblem(name: string): string | null {
  const typed = name.trim();
  if (!typed) return 'Type a header name.';
  if (typed.length > MAX_KEY_HEADER_LENGTH) return 'That header name is too long.';
  if (!TOKEN.test(typed)) return 'A header name can only have letters, numbers and - _ . symbols.';
  if (NOT_FOR_A_KEY.has(typed.toLowerCase())) return `${typed} is used for the request itself. Pick the name the App asks for.`;
  return null;
}

/** The extra headers without one that has this name (any capitals): the key that now goes there replaces it. */
export function withoutHeader(headers: Record<string, string> | null | undefined, name: string): Record<string, string> | null {
  if (!headers) return null;
  return Object.fromEntries(Object.entries(headers).filter(([key]) => key.toLowerCase() !== name.toLowerCase()));
}

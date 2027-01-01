import { parse } from 'tldts';
import { prisma } from '@/lib/db';
import { nameFromAddress } from '@/lib/mcp/app-names';
import { findSignIn, type DiscoveryFetch } from '@/lib/mcp/oauth-discovery';
import { isAllowedServerUrl, pinnedFetch } from '@/lib/mcp/outbound-guard';
import { testMcpConnection } from '@/lib/mcp/test-connection';
import { logoPath } from '@/lib/provider-apps/directory';

/**
 * "App website or MCP link": what a person typed, turned into the MCP link to show them. A link that answers as one is used as given. For a
 * website, the link is looked for in this order: our own App list, the card the site publishes under /.well-known/, the public MCP registry
 * (only names verified for that domain), then the usual places.
 *
 * Every address here comes from a person or from what a stranger's site says, so every request goes through `pinnedFetch` (no private or
 * internal address, the name never resolved twice), each redirect is checked again, each request and the whole search have a time limit, and
 * only a little of any answer is read. Nothing is connected and no key or sign-in is ever sent: the person confirms the address first.
 */

export type LinkAuth = 'signIn' | 'key' | 'none';
export type FoundBy = 'given' | 'list' | 'card' | 'registry' | 'guess';

export type FindLinkResult =
  | { status: 'found'; serverUrl: string; auth: LinkAuth; name: string; logo: string | null; foundBy: FoundBy }
  /** It reads as a link but did not say how it works: the person is asked. */
  | { status: 'unknown'; serverUrl: string; name: string }
  | { status: 'not_found'; website: string }
  | { status: 'refused'; reason: 'not_an_address' | 'private_address' };

const SEARCH_MS = 16_000;
const REQUEST_MS = 5_000;
const MAX_BYTES = 64 * 1024;
const MAX_HOPS = 3;
const REGISTRY = 'https://registry.modelcontextprotocol.io/v0/servers';
const CARD_PATHS = ['/.well-known/mcp-server-card', '/.well-known/mcp/server-card.json', '/.well-known/mcp.json'];

const limit = (overall: AbortSignal): AbortSignal => AbortSignal.any([overall, AbortSignal.timeout(REQUEST_MS)]);

/** A request that follows a few redirects, each one checked like the first, and says which address answered. */
async function ask(url: string, init: { method?: string; headers?: Record<string, string>; body?: string }, signal: AbortSignal, httpsOnly: boolean): Promise<{ response: Response; from: string }> {
  let next = url;
  for (let hop = 0; ; hop += 1) {
    if (!isAllowedServerUrl(next) || (httpsOnly && !next.startsWith('https://'))) throw new Error('Address not allowed');
    const response = await pinnedFetch(next, { ...init, signal });
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
    if (!location) return { response, from: next };
    await response.body?.cancel().catch(() => undefined);
    if (hop >= MAX_HOPS) throw new Error('Too many redirects');
    next = new URL(location, next).toString();
  }
}

/** The first of an answer, at most `MAX_BYTES`, stopping early once `enough` is true: an event stream may never end. */
async function start(response: Response, enough: (text: string) => boolean = () => false): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  let read = 0;
  try {
    while (read < MAX_BYTES && !enough(text)) {
      const { done, value } = await reader.read();
      if (done) break;
      read += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    // Cut off: what arrived is what there is
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return text;
}

async function json(url: string, overall: AbortSignal): Promise<unknown> {
  try {
    const { response } = await ask(url, { headers: { accept: 'application/json' } }, limit(overall), true);
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    return JSON.parse(await start(response));
  } catch {
    return null;
  }
}

/**
 * How an address answers the first message of the protocol, sent with no sign-in: `open` answered it, `auth` asks for a sign-in or a key the
 * way the protocol says, `unauthorized` asks for one without saying how, `denied` only forbids, `no` is something else.
 */
type Answer = 'open' | 'auth' | 'unauthorized' | 'denied' | 'no';

const refused = (answer: Answer): boolean => answer === 'unauthorized' || answer === 'denied';

const KNOCK_ID = 'find';
/** How long ending the session a knock opened may take. */
const END_MS = 2_000;

/** True once the text holds the successful answer to the knock: as JSON, or as one event of an event stream. */
function initialized(text: string): boolean {
  const data = text
    .split(/\r\n\r\n|\n\n|\r\r/)
    .map((event) => event.split(/\r\n|\r|\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n'))
    .filter(Boolean);
  return [text, ...data].some((one) => {
    try {
      const message = record(JSON.parse(one));
      return message.jsonrpc === '2.0' && message.id === KNOCK_ID && typeof record(message.result).protocolVersion === 'string';
    } catch {
      return false;
    }
  });
}

/** A server that keeps sessions is told this one is over. Never fails. */
async function end(url: string, session: string): Promise<void> {
  try {
    const response = await pinnedFetch(url, { method: 'DELETE', headers: { 'mcp-session-id': session }, signal: AbortSignal.timeout(END_MS) });
    await response.body?.cancel();
  } catch {
    // It runs out by itself
  }
}

async function knock(url: string, overall: AbortSignal): Promise<Answer> {
  try {
    const { response, from } = await ask(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: KNOCK_ID, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'universe', version: '1.0.0' } } }),
      },
      limit(overall),
      false,
    );
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      if (/bearer/i.test(response.headers.get('www-authenticate') ?? '')) return 'auth';
      return response.status === 401 ? 'unauthorized' : 'denied';
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return 'no';
    }
    const answer = initialized(await start(response, initialized)) ? 'open' : 'no';
    const session = response.headers.get('mcp-session-id');
    if (session) await end(from, session);
    return answer;
  } catch {
    return 'no';
  }
}

async function within<T, F>(work: Promise<T>, signal: AbortSignal, otherwise: F): Promise<T | F> {
  if (signal.aborted) return otherwise;
  let stop = () => {};
  const late = new Promise<F>((resolve) => {
    stop = () => resolve(otherwise);
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** How a link that answered is signed in to, or null when the check that would tell did not finish. */
async function authOf(url: string, answer: Answer, overall: AbortSignal): Promise<LinkAuth | null> {
  let challenge: string | null = null;
  if (answer === 'open') {
    // Some answer the first message to anyone and ask for the sign-in at the next one
    const onChallenge = (sent: string) => (challenge = sent);
    const tried = await within(testMcpConnection({ serverUrl: url, authType: 'none', authConfig: null }, { signal: overall, onChallenge }), overall, null);
    // "No sign-in" is said only of a link that listed its tools without one
    if (tried?.success) return 'none';
    if (!tried || (tried.status !== 401 && tried.status !== 403)) return null;
  }
  const fetcher: DiscoveryFetch = (address, init) => pinnedFetch(address, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, overall]) : limit(overall) });
  let unreachable = false;
  const found = await within(findSignIn(url, fetcher, { challenge, onUnreachable: () => (unreachable = true) }).catch(() => null), overall, null);
  if (found) return 'signIn';
  // "Takes a key" is said only of a look that finished, got every answer and found no sign-in
  return overall.aborted || unreachable ? null : 'key';
}

/** The address typed, with https:// put in front when no scheme was typed. */
function addressOf(typed: string): { text: string; url: URL } | null {
  const trimmed = typed.trim();
  if (!trimmed || trimmed.length > 2000 || /\s/.test(trimmed)) return null;
  const text = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(text);
    // A name with a dot in it, or an IPv6 address written in its brackets
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || !(url.hostname.includes('.') || url.hostname.startsWith('['))) return null;
    return { text, url };
  } catch {
    return null;
  }
}

const looksLikeLink = (url: URL): boolean => /(^|\/)(mcp|sse)(\/|$)/i.test(url.pathname);

/** The names a website goes by: the host typed (without www) and the domain it belongs to (`app.asana.com` is Asana's `asana.com`). */
function sitesOf(url: URL): string[] {
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  // A numbered IPv6 address is no site to look anything up for
  if (host.startsWith('[')) return [];
  const domain = parse(host, { allowPrivateDomains: true }).domain;
  return [...new Set(domain ? [host, domain] : [])];
}

interface Candidate {
  serverUrl: string;
  name: string | null;
  foundBy: FoundBy;
}

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const words = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 80) : null);

/** An https address with nothing left to fill in, or null. */
function usable(value: unknown, base?: string): string | null {
  if (typeof value !== 'string' || !value || value.includes('{') || value.length > 2000) return null;
  try {
    const url = new URL(value, base);
    return url.protocol === 'https:' && !url.username && !url.password && isAllowedServerUrl(url.toString()) ? url.toString() : null;
  } catch {
    return null;
  }
}

/** The remote address a server card or a registry entry names: the streaming one first. */
function remoteOf(entry: unknown, base?: string): string | null {
  const body = record(entry);
  const remotes = Array.isArray(body.remotes) ? body.remotes.map(record) : [];
  for (const remote of [...remotes].sort((a, b) => Number(b.type === 'streamable-http') - Number(a.type === 'streamable-http'))) {
    const address = usable(remote.url, base);
    if (address) return address;
  }
  return usable(record(body.transport).endpoint ?? record(body.transport).url, base) ?? usable(body.endpoint ?? body.url, base);
}

async function fromList(sites: string[]): Promise<Candidate[]> {
  const entries = await prisma.appCatalogEntry.findMany({
    // An App used with Universe's key keeps its address to Orbit: it is never handed to whoever asks about its website
    where: { AND: [{ OR: [{ enabled: true }, { ownSignInOn: true }] }, { OR: [{ access: null }, { access: { not: 'universe' } }] }] },
    select: { name: true, serverUrl: true },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
  });
  return entries.flatMap((entry) => {
    const address = usable(entry.serverUrl);
    if (!address) return [];
    const host = new URL(address).hostname.toLowerCase();
    return sites.some((site) => host === site || host.endsWith(`.${site}`)) ? [{ serverUrl: address, name: entry.name, foundBy: 'list' as const }] : [];
  });
}

async function fromCards(sites: string[], overall: AbortSignal): Promise<Candidate[]> {
  const cards = sites.flatMap((site) => CARD_PATHS.map((path) => `https://${site}${path}`));
  const found = await Promise.all(
    cards.map(async (card): Promise<Candidate | null> => {
      const body = record(await json(card, overall));
      const address = remoteOf(body, card);
      return address ? { serverUrl: address, name: words(body.title) ?? words(record(body.serverInfo).title), foundBy: 'card' } : null;
    }),
  );
  return found.filter((one): one is Candidate => !!one);
}

/** Only entries under the domain's own name (`linear.app` publishes as `app.linear/…`), which the registry gives to whoever proves the domain. */
async function fromRegistry(sites: string[], overall: AbortSignal): Promise<Candidate[]> {
  const found = await Promise.all(
    sites.map(async (site) => {
      const prefix = site.split('.').reverse().join('.');
      const body = record(await json(`${REGISTRY}?search=${encodeURIComponent(prefix)}&version=latest&limit=30`, overall));
      const servers = Array.isArray(body.servers) ? body.servers.map(record) : [];
      return servers.flatMap((row): Candidate[] => {
        const server = record(row.server ?? row);
        const status = record(record(row._meta)['io.modelcontextprotocol.registry/official']).status;
        if (typeof server.name !== 'string' || !server.name.startsWith(`${prefix}/`) || (status && status !== 'active')) return [];
        const address = remoteOf(server);
        return address ? [{ serverUrl: address, name: words(server.title), foundBy: 'registry' }] : [];
      });
    }),
  );
  return found.flat().slice(0, 4);
}

const usualPlaces = (sites: string[]): Candidate[] =>
  [...new Set([`https://mcp.${sites[sites.length - 1]}/mcp`, ...sites.map((site) => `https://${site}/mcp`)])].map((serverUrl) => ({ serverUrl, name: null, foundBy: 'guess' }));

async function foundAs(candidate: Candidate, answer: Answer, overall: AbortSignal): Promise<FindLinkResult> {
  const [auth, listed] = await Promise.all([
    authOf(candidate.serverUrl, answer, overall),
    candidate.name ? Promise.resolve(candidate.name) : Promise.resolve(nameFromAddress(candidate.serverUrl)),
  ]);
  const name = listed ?? new URL(candidate.serverUrl).host;
  if (!auth) return { status: 'unknown', serverUrl: candidate.serverUrl, name };
  const app = await prisma.providerApp.findFirst({ where: { nameKey: name.toLowerCase(), duplicateOf: null, logoUrl: { not: null } }, select: { key: true } });
  return { status: 'found', serverUrl: candidate.serverUrl, auth, name, logo: app ? logoPath(app.key) : null, foundBy: candidate.foundBy };
}

export async function findMcpLink(typed: string): Promise<FindLinkResult> {
  const address = addressOf(typed);
  if (!address) return { status: 'refused', reason: 'not_an_address' };
  if (!isAllowedServerUrl(address.text)) return { status: 'refused', reason: 'private_address' };
  const overall = AbortSignal.timeout(SEARCH_MS);
  const { url, text } = address;

  const answer = await knock(text, overall);
  const specific = url.pathname !== '/';
  // A full link is used as given: one that asks who is calling at its own path is a link, whatever the path is named
  if (answer === 'open' || answer === 'auth' || (refused(answer) && looksLikeLink(url)) || (answer === 'unauthorized' && specific)) return foundAs({ serverUrl: text, name: null, foundBy: 'given' }, answer, overall);
  if (specific && looksLikeLink(url)) return { status: 'unknown', serverUrl: text, name: nameFromAddress(text) ?? url.host };

  const sites = sitesOf(url);
  if (sites.length === 0) return { status: 'not_found', website: url.host };
  const [listed, cards, registry] = await Promise.all([fromList(sites), fromCards(sites, overall), fromRegistry(sites, overall)]);
  // Best first, one address once, and all knocked on together: the first in this order that answers is the one
  const seen = new Set<string>();
  const candidates = [...listed, ...cards, ...registry, ...usualPlaces(sites)].filter((one) => !seen.has(one.serverUrl) && !!seen.add(one.serverUrl)).slice(0, 10);
  const answers = await Promise.all(candidates.map((one) => knock(one.serverUrl, overall)));
  // A guessed place has to speak the protocol; one that somebody named for this site may also just refuse
  const at = candidates.findIndex((one, i) => answers[i] === 'open' || answers[i] === 'auth' || (refused(answers[i]) && one.foundBy !== 'guess'));
  // Nothing for the site, and the address typed only forbade: it may still be the link, so the person is asked how it works
  if (at < 0 && specific && answer === 'denied') return { status: 'unknown', serverUrl: text, name: nameFromAddress(text) ?? url.host };
  if (at < 0) return { status: 'not_found', website: url.host.replace(/^www\./, '') };
  return foundAs(candidates[at], answers[at], overall);
}

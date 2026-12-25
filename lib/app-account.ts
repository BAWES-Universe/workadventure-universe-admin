/**
 * Which account a person's App is signed in to, as the App itself reports it: the email or handle a Brick's Send and Pay cards name
 * ("From sara@noor.co on Gmail"). Read in the background after a sign-in and, for connections made before, at their next use or when
 * their owner opens Apps, always with what the sign-in already allows. Nothing waits for it and nothing fails because of it: an App
 * that gives none keeps its name on the card. Never guessed, never taken from what a model or a person typed, never read out of a
 * token.
 *
 * It is personal data: kept only on the person's own connection (never a universe's own App), sent only to that person
 * (`ownAccount`, in their own list of Apps), never written to a log, and cleared by every write that puts another sign-in on the
 * connection. It goes with the connection when the App is disconnected or the account is deleted.
 */
import type { AppConnection } from '@prisma/client';
import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { getAdapter } from '@/lib/app-adapter';
import { resolveOnApp } from '@/lib/provider-apps/resolve';
import { isAccessTokenStale, parseOAuthConfig, type McpOAuthConfig } from '@/lib/mcp/oauth-token';
import { checkOutboundUrl, pinnedFetch } from '@/lib/mcp/outbound-guard';
import { readGitHubAuth } from '@/lib/github/connection';
import { cleanAccount } from '@/lib/app-account-address';

/** An App that did not answer is asked again at a use this long after, never sooner. */
const ASK_AGAIN_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 10_000;
/** The most of an identity answer that is read. */
const ANSWER_MAX = 100_000;

/** `none`: the App answered and gave no address (not asked again for this sign-in). `later`: no answer, asked again another day. */
type Read = { status: 'read'; account: string } | { status: 'none' } | { status: 'later' };

const found = (value: unknown): Read => {
  const account = cleanAccount(value);
  return account ? { status: 'read', account } : { status: 'none' };
};

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

const email = (value: unknown): string | null => (typeof value === 'string' && /^[^\s@]+@[^\s@]+$/.test(value.trim()) ? value : null);

/* --------------------------------- ready-made Apps --------------------------------- */

/**
 * The ready-made Apps that can say who is signed in: each one's own "who am I" action, and where its answer holds the address. An App
 * not listed here keeps its name. Each reads only what the App's own API names so; an answer in another shape gives nothing.
 */
const PROFILES: Record<string, { tool: string; arguments: Record<string, unknown>; pick: (data: Record<string, unknown>) => unknown }> = {
  gmail: { tool: 'GMAIL_GET_PROFILE', arguments: { user_id: 'me' }, pick: (data) => email(data.emailAddress) },
  googlecalendar: { tool: 'GOOGLECALENDAR_GET_CURRENT_USER', arguments: {}, pick: (data) => email(data.email) },
  googledrive: { tool: 'GOOGLEDRIVE_GET_ABOUT', arguments: { fields: 'user' }, pick: (data) => email(record(data.user).emailAddress) },
  dropbox: { tool: 'DROPBOX_GET_ABOUT_ME', arguments: {}, pick: (data) => email(data.email) },
  // A guest's principal name ("…#EXT#@…") is the directory's own made-up one, not an address the person knows
  outlook: { tool: 'OUTLOOK_GET_PROFILE', arguments: {}, pick: (data) => email(data.mail) ?? (String(data.userPrincipalName ?? '').includes('#EXT#') ? null : email(data.userPrincipalName)) },
  // A handle is one person's only inside its workspace, so the workspace is named with it
  slack: { tool: 'SLACK_TEST_AUTH', arguments: {}, pick: (data) => (cleanAccount(data.user) && cleanAccount(data.team) ? `${cleanAccount(data.user)} (${cleanAccount(data.team)})` : null) },
  github: { tool: 'GITHUB_GET_THE_AUTHENTICATED_USER', arguments: {}, pick: (data) => data.login },
};

/** The App's answer, out of the one or two wrappers the provider puts around some. */
function unwrapped(data: unknown): Record<string, unknown> {
  let out = record(data);
  for (const key of ['data', 'response_data']) if (out[key] && typeof out[key] === 'object') out = record(out[key]);
  return out;
}

async function readReadyMade(connection: AppConnection): Promise<Read> {
  const adapter = getAdapter();
  const toolkit = connection.providerToolkit;
  if (!adapter?.whoIs || !toolkit || !connection.ownerId || !connection.providerAccountId || !(await resolveOnApp(toolkit))) return { status: 'later' };
  const profile = PROFILES[toolkit];
  // The account is always named, so no other account of theirs can answer
  const used = await adapter.whoIs({ person: connection.ownerId, toolkit, tool: profile.tool, arguments: profile.arguments, providerAccountId: connection.providerAccountId });
  return used.ok ? found(profile.pick(unwrapped(used.data))) : { status: 'later' };
}

/* --------------------------------- signed-in links --------------------------------- */

type AccountFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

let fetchForTests: AccountFetch | null = null;

/** For tests: a fake in place of the network (null to go back to it). */
export function setAccountFetchForTests(fake: AccountFetch | null): void {
  fetchForTests = fake;
}

async function getJson(url: string, headers: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const init = { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) };
  let response: Response;
  if (fetchForTests) response = await fetchForTests(url, init);
  else {
    if (!(await checkOutboundUrl(url)).allowed) return { status: 403, body: {} };
    // Never follows a redirect, so the token goes only where the sign-in's own server said
    response = await pinnedFetch(url, init);
  }
  const text = await response.text();
  if (!response.ok || text.length > ANSWER_MAX) return { status: response.status, body: {} };
  try {
    return { status: response.status, body: record(JSON.parse(text)) };
  } catch {
    return { status: response.status, body: {} };
  }
}

/** A sign-in that was already allowed to say who signed in (OpenID Connect: `openid` with `email` or `profile`). Never asked for here. */
const namesThePerson = (config: McpOAuthConfig): boolean => {
  const scopes = String(config.scopes ?? '').split(/[\s,]+/);
  return scopes.includes('openid') && (scopes.includes('email') || scopes.includes('profile'));
};

/** Where the sign-in's server may publish what it is: beside its token endpoint, nearest first, then at its root. */
function metadataUrls(tokenUrl: string): string[] {
  const url = new URL(tokenUrl);
  const parts = url.pathname.split('/').filter(Boolean);
  const bases: string[] = [];
  // An issuer with a path (/realms/x, /oauth2/default) sits one or more steps above its token endpoint
  for (let keep = parts.length - 1; keep > 0 && bases.length < 3; keep -= 1) bases.push(`${url.origin}/${parts.slice(0, keep).join('/')}`);
  bases.push(url.origin);
  return [...bases.map((base) => `${base}/.well-known/openid-configuration`), `${url.origin}/.well-known/oauth-authorization-server`];
}

function signedInConfig(connection: AppConnection): McpOAuthConfig | null {
  if (connection.authType !== 'oauth' || !connection.authConfig) return null;
  try {
    const config = parseOAuthConfig(decryptApiKey(connection.authConfig));
    return config?.accessToken && config.tokenUrl && !config.reconnectRequired && namesThePerson(config) ? config : null;
  } catch {
    return null;
  }
}

async function readSignedIn(connection: AppConnection): Promise<Read> {
  const config = signedInConfig(connection);
  if (!config?.tokenUrl || !config.accessToken) return { status: 'none' };
  if (!config.tokenUrl.startsWith('https:')) return { status: 'none' };
  let unreached = false;
  for (const url of metadataUrls(config.tokenUrl)) {
    const metadata = await getJson(url, {}).catch(() => null);
    if (!metadata || metadata.status >= 500 || metadata.status === 429) {
      unreached = true;
      continue;
    }
    const endpoint = metadata.body.userinfo_endpoint;
    // Only the metadata of the very server that gave this token: its own token endpoint is the one the sign-in used
    if (metadata.body.token_endpoint !== config.tokenUrl || typeof endpoint !== 'string' || !endpoint.startsWith('https:')) continue;
    const answer = await getJson(endpoint, { authorization: `Bearer ${config.accessToken}` });
    if (answer.status >= 500 || answer.status === 429 || answer.status === 401) return { status: 'later' };
    const info = answer.body;
    if (typeof info.sub !== 'string') return { status: 'none' };
    // An address the server says it never checked is not shown as theirs; the handle it reports is
    return found((info.email_verified === false ? null : email(info.email)) ?? info.preferred_username);
  }
  return unreached ? { status: 'later' } : { status: 'none' };
}

/* ------------------------------------- reading ------------------------------------- */

interface Way {
  read: (connection: AppConnection) => Promise<Read>;
  /** The fields that hold the sign-in an answer is about: it is saved only while they are unchanged. */
  same: (connection: AppConnection) => { providerAccountId?: string | null; authConfig?: string | null };
}

/** How this connection can say who it is signed in as, right now; null when it cannot (or not yet). */
function wayFor(connection: AppConnection): Way | null {
  // A universe's own App is nobody's account to name, and a key App or a key or token link reports none
  if (!connection.ownerId || connection.universeId || connection.kind !== 'mcp' || connection.signInLostAt) return null;
  if (connection.source === 'ready_made') {
    if (!connection.providerToolkit || !Object.hasOwn(PROFILES, connection.providerToolkit) || !connection.providerAccountId || !connection.providerConfirmedAt || !getAdapter()?.whoIs) return null;
    return { read: readReadyMade, same: (row) => ({ providerAccountId: row.providerAccountId }) };
  }
  if (connection.source === 'github') {
    // Saved with the sign-in since; read from it for a connection made before (no call is made)
    if (!readGitHubAuth(connection)?.accessToken) return null;
    return { read: async (row) => found(readGitHubAuth(row)?.login), same: (row) => ({ authConfig: row.authConfig }) };
  }
  const config = signedInConfig(connection);
  // A token past its time is left to the calls that renew it; it is read at a use after that
  if (!config || isAccessTokenStale(config)) return null;
  return { read: readSignedIn, same: (row) => ({ authConfig: row.authConfig }) };
}

const reading = new Map<string, Promise<void>>();

const due = (connection: AppConnection): boolean =>
  connection.accountAddress === null && (connection.accountCheckedAt === null || Date.now() - connection.accountCheckedAt.getTime() >= ASK_AGAIN_MS);

async function read(connectionId: string): Promise<void> {
  const connection = await prisma.appConnection.findUnique({ where: { id: connectionId } });
  const way = connection && due(connection) ? wayFor(connection) : null;
  if (!connection || !way) return;
  // Claimed first, so two servers never ask at once and one that never answers is left alone for a day
  const claim = new Date();
  const claimed = await prisma.appConnection.updateMany({
    where: { id: connectionId, accountAddress: null, accountCheckedAt: connection.accountCheckedAt },
    data: { accountCheckedAt: claim },
  });
  if (claimed.count !== 1) return;
  const answer = await way.read(connection);
  if (answer.status === 'later') return;
  const saved = await prisma.appConnection.updateMany({
    where: { id: connectionId, ...way.same(connection) },
    data: { accountAddress: answer.status === 'read' ? answer.account : '' },
  });
  // The sign-in changed while the App was asked (a renewal, or another account): that answer is dropped and it is asked again
  if (saved.count === 0) await prisma.appConnection.updateMany({ where: { id: connectionId, accountCheckedAt: claim }, data: { accountCheckedAt: null } });
}

function start(connectionId: string): void {
  if (reading.has(connectionId)) return;
  const work = read(connectionId)
    // Only the kind of failure is written: an error's text can carry what was read
    .catch((error) => console.error('[AppAccount] Could not read the account of a connection:', error instanceof Error ? error.name : 'unknown'))
    .finally(() => reading.delete(connectionId));
  reading.set(connectionId, work);
}

/** Reads the account in the background when it is not known and can be. Returns at once and never throws. */
export function readAccountLater(connection: AppConnection): void {
  try {
    if (due(connection) && wayFor(connection)) start(connection.id);
  } catch (error) {
    console.error('[AppAccount] Could not look at a connection:', error instanceof Error ? error.name : 'unknown');
  }
}

/** The same, right after a sign-in was saved, when only the id is at hand. */
export function readAccountAfterSignIn(connectionId: string): void {
  start(connectionId);
}

/** For tests: resolves when every read that was started has ended. */
export async function accountsRead(): Promise<void> {
  while (reading.size > 0) await Promise.all(reading.values());
}

/**
 * The account to send to the connection's OWNER, or nothing. A GitHub connection that uses a key of another account (or one of an
 * unknown account) for some repository names none: a card could be about that repository.
 */
export function ownAccount(connection: AppConnection, repoKeyLogins: readonly (string | null)[] = []): string | undefined {
  if (!connection.ownerId || connection.universeId) return undefined;
  // GitHub's is read from the sign-in itself, while there is one: a key that was dropped leaves no account to name
  const auth = connection.source === 'github' ? readGitHubAuth(connection) : null;
  const account = connection.source === 'github' ? (auth?.accessToken ? cleanAccount(auth.login) : null) : connection.accountAddress;
  if (!account) return undefined;
  if (connection.source === 'github' && repoKeyLogins.some((login) => login?.toLowerCase() !== account.toLowerCase())) return undefined;
  return account;
}

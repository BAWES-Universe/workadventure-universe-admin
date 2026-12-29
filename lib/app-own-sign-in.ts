import type { AppConnection } from '@prisma/client';
import type { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { beginConnectionSignIn, confirmIfPending, connectedState, SETUP_MOVED } from '@/lib/app-connections';
import { connectFromCatalog } from '@/lib/app-catalog';
import { getOAuthCallbackUrl, validateOAuthCallbackUrl } from '@/lib/oauth-callback';
import { registerClient, type DiscoveryFetch } from '@/lib/mcp/oauth-discovery';
import { signInOf } from '@/lib/mcp/sign-in-of';
import { parseOAuthConfig, setupForSignIn, type McpOAuthConfig } from '@/lib/mcp/oauth-token';
import { startOAuth } from '@/lib/mcp/oauth-start';
import { pinnedFetch } from '@/lib/mcp/outbound-guard';
import { createMcpServerSchema } from '@/lib/mcp/server-input';
import { forgetCodesEnded } from '@/lib/app-codes-ended';
import { canSignInItsOwnWay, signedInOnce } from '@/lib/app-own-sign-in-read';
import { resolveApp, resolveOnApp, type ResolvedApp } from '@/lib/provider-apps/resolve';

/**
 * An App of the directory that signs people in on its own, chosen by a super admin on "Apps: use and demand" when we have the details and it
 * works better than the ready-made way. It is kept as an entry of the list a super admin keeps (`own_sign_in`), under the App's own key:
 *
 * - new sign-ins go to the App's own address; a person who already connected the App the ready-made way keeps that connection;
 * - turned off again, the entry stays, so the people who signed in that way keep theirs and still see it as theirs;
 * - a person reaches it from the App's own page, never as a second App under "Connect another".
 */

const offered = (app: ResolvedApp | null): app is ResolvedApp => !!app && canSignInItsOwnWay(app);

export interface OwnSignInView {
  /** False for an App that needs no sign-in, and for GitHub. */
  available: boolean;
  name: string;
  on: boolean;
  address: string;
  /** A Client ID and secret are kept for it: saving the same address with the fields left empty keeps them. */
  hasClient: boolean;
}

/** What the sheet of an App shows about its sign-in, or null for an App that is not in the directory. Never the client or its secret. */
export async function readOwnSignIn(key: string): Promise<OwnSignInView | null> {
  const app = await resolveApp(key);
  if (!app) return null;
  const entry = await prisma.appCatalogEntry.findUnique({ where: { key } });
  const mine = entry?.ownSignIn ? entry : null;
  return { available: offered(app), name: app.name, on: !!mine?.ownSignInOn, address: mine?.serverUrl ?? '', hasClient: !!mine?.authConfig };
}

export interface SaveOwnSignIn {
  key: string;
  on: boolean;
  serverUrl?: string;
  clientId?: string;
  clientSecret?: string;
  /** Where the super admin was shown that sign-ins finish: nothing is saved when the address now says another host. */
  tokenHost?: string;
  /** The super admin was told the address is not secure and chose to use it. */
  acceptInsecure?: boolean;
}

export type SaveOutcome =
  | { status: 'saved'; view: OwnSignInView }
  | { status: 'unknown_app' }
  /** Not https: nothing is saved until the super admin chooses. */
  | { status: 'insecure' }
  /** The App wants Universe registered there first: a super admin does that once and brings back its Client ID. */
  | { status: 'register'; developerUrl: string | null; message: string }
  /** The address now finishes sign-ins somewhere else than what was shown: the page checks it again. */
  | { status: 'changed'; message: string }
  | { status: 'refused'; message: string };

const isSecure = (address: string): boolean => new URL(address).protocol === 'https:';

/** How a secret typed in by hand is sent: in the form when the App says it takes that, else as a Basic header (RFC 6749 2.3.1, RFC 8414). */
const typedClientMethod = (supported: string[] | null): string => (supported?.includes('client_secret_post') ? 'client_secret_post' : 'client_secret_basic');

/** Every request is made to the address that was checked, and no redirect is followed. */
const fetcher: DiscoveryFetch = (url, init) => pinnedFetch(url, init);

export type PreparedSignIn =
  | { status: 'ok'; authConfig: string }
  | { status: 'insecure' }
  /** No client was typed and the App would not register one. */
  | { status: 'register'; developerUrl: string | null }
  /** The address now finishes sign-ins somewhere else than what was shown. */
  | { status: 'changed'; message: string }
  | { status: 'refused'; message: string };

type FoundSignIn = NonNullable<Awaited<ReturnType<typeof signInOf>>>;

/** The sign-in an address has now, refused when it has none or finishes somewhere else than what the super admin was shown. */
async function findSignIn(name: string, serverUrl: string, tokenHost?: string): Promise<{ status: 'found'; found: FoundSignIn } | { status: 'changed' | 'refused'; message: string }> {
  let found;
  try {
    found = await signInOf(serverUrl, fetcher);
  } catch {
    found = null;
  }
  if (!found) return { status: 'refused', message: `We couldn’t find a sign-in at this address. Check it in ${name}’s help pages.` };
  // Where sign-ins finish is where the codes go: nothing is kept when it moved since the super admin was shown it
  if (tokenHost && new URL(found.tokenUrl).host !== tokenHost) return { status: 'changed', message: 'The sign-in at this address changed since it was checked. Check it again.' };
  return { status: 'found', found };
}

/**
 * The sign-in setup of an App at an address: found at the address, with the client typed in or one registered there. Used for an App's own
 * sign-in and for an App a super admin adds (lib/added-apps). The answer holds the client's secret: it is encrypted before it is kept.
 */
export async function prepareSignIn(name: string, serverUrl: string, input: { clientId: string; clientSecret: string; acceptInsecure: boolean; tokenHost?: string }): Promise<PreparedSignIn> {
  const at = await findSignIn(name, serverUrl, input.tokenHost);
  return at.status === 'found' ? setUpSignIn(name, serverUrl, at.found, input) : { status: at.status, message: at.message };
}

/** The setup to keep for a sign-in that was found. */
async function setUpSignIn(name: string, serverUrl: string, found: FoundSignIn, input: { clientId: string; clientSecret: string; acceptInsecure: boolean }): Promise<PreparedSignIn> {
  const refused = (message: string): PreparedSignIn => ({ status: 'refused', message });
  if ((!isSecure(found.authorizeUrl) || !isSecure(found.tokenUrl)) && !input.acceptInsecure) return { status: 'insecure' };

  let client: { clientId: string; clientSecret: string | null; authMethod: string } | null = input.clientId
    ? { clientId: input.clientId, clientSecret: input.clientSecret || null, authMethod: typedClientMethod(found.authMethodsSupported) }
    : null;
  if (!client) {
    const callbackUrl = getOAuthCallbackUrl();
    if (!callbackUrl || validateOAuthCallbackUrl(callbackUrl)) return refused('Orbit’s own address isn’t set up for sign-ins, so nothing can be connected yet.');
    client = await registerClient(serverUrl, found, callbackUrl, fetcher);
  }
  if (!client) return { status: 'register', developerUrl: found.documentationUrl };

  const scopes = found.scopesSupported ?? [];
  const authConfig = JSON.stringify({
    clientId: client.clientId,
    ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
    // Only the Basic header is written down: a secret goes in the form otherwise
    ...(client.clientSecret && client.authMethod === 'client_secret_basic' ? { tokenAuthMethod: 'client_secret_basic' } : {}),
    authorizeUrl: found.authorizeUrl,
    tokenUrl: found.tokenUrl,
    ...(found.issuer ? { issuer: found.issuer } : {}),
    scopes: scopes.join(' '),
    scopesSupported: found.scopesSupported,
    ...(found.revocationUrl ? { revocationUrl: found.revocationUrl } : {}),
    // Typed in by a super admin: told when the App stops accepting it, with where new ones are made (lib/app-codes-ended.ts)
    ...(input.clientId ? { byHand: true, developerUrl: found.documentationUrl } : {}),
  });
  const setup = createMcpServerSchema.safeParse({ name, serverUrl, authType: 'oauth', authConfig });
  if (!setup.success) return refused(`The sign-in ${name} described can’t be used. Check the address.`);
  return { status: 'ok', authConfig };
}

export async function saveOwnSignIn(input: SaveOwnSignIn): Promise<SaveOutcome> {
  const app = await resolveApp(input.key);
  if (!offered(app)) return { status: 'unknown_app' };
  const saved = async (): Promise<SaveOutcome> => {
    const view = await readOwnSignIn(input.key);
    return view ? { status: 'saved', view } : { status: 'unknown_app' };
  };
  const refused = (message: string): SaveOutcome => ({ status: 'refused', message });

  if (!input.on) {
    await prisma.appCatalogEntry.updateMany({ where: { key: input.key, ownSignIn: true }, data: { ownSignInOn: false } });
    return saved();
  }

  const existing = await prisma.appCatalogEntry.findUnique({ where: { key: input.key } });
  if (existing && !existing.ownSignIn) return refused(`${app.name} is already on your own list of App links.`);

  const serverUrl = input.serverUrl?.trim() ?? '';
  const address = createMcpServerSchema.safeParse({ name: app.name, serverUrl, authType: 'none' });
  if (!address.success) return refused('That isn’t a public web address. Check it and try again.');
  const clientId = input.clientId?.trim() ?? '';
  const clientSecret = input.clientSecret?.trim() ?? '';
  if (clientSecret && !clientId) return refused('Add the Client ID that goes with this secret.');

  const sameAddress = existing?.serverUrl === serverUrl;
  // Asked once for each new address: one already saved was chosen before
  if (!sameAddress && !isSecure(serverUrl) && !input.acceptInsecure) return { status: 'insecure' };

  const at = await findSignIn(app.name, serverUrl, input.tokenHost);
  if (at.status === 'changed') return { status: 'changed', message: at.message };
  if (at.status === 'refused') return refused(at.message);
  // The same address with nothing typed keeps the sign-in it has, so turning it off and on again registers nothing new, as long as the
  // address still signs in at the same places
  if (existing && sameAddress && !clientId && signsInAt(existing.authConfig, at.found)) {
    await prisma.appCatalogEntry.update({ where: { key: input.key }, data: { ownSignInOn: true } });
    return saved();
  }

  const prepared = await setUpSignIn(app.name, serverUrl, at.found, { clientId, clientSecret, acceptInsecure: !!input.acceptInsecure });
  if (prepared.status === 'insecure') return { status: 'insecure' };
  if (prepared.status === 'refused') return refused(prepared.message);
  if (prepared.status === 'changed') return { status: 'changed', message: prepared.message };
  if (prepared.status === 'register') return { status: 'register', developerUrl: prepared.developerUrl, message: `${app.name} wants Universe to register first.` };
  const { authConfig } = prepared;

  const data = { name: app.name, serverUrl, authType: 'oauth', authConfig: encryptApiKey(authConfig), enabled: false, ownSignIn: true, ownSignInOn: true };
  await prisma.appCatalogEntry.upsert({
    where: { key: input.key },
    create: { ...data, key: input.key, blurb: (app.blurb || app.name).slice(0, 200) },
    update: data,
  });
  if (clientId) await forgetCodesEnded(input.key);
  return saved();
}

/** Whether a kept setup still sends people, and their codes, where the address says now. */
function signsInAt(authConfig: string | null, found: { authorizeUrl: string; tokenUrl: string }): boolean {
  if (!authConfig) return false;
  try {
    const config = parseOAuthConfig(decryptApiKey(authConfig));
    return config?.authorizeUrl === found.authorizeUrl && config?.tokenUrl === found.tokenUrl;
  } catch {
    return false;
  }
}

/** What makes a sign-in: the address, the client and where the person is sent. Never the tokens. */
function setupOf(serverUrl: string, authConfig: string | null): string | null {
  if (!authConfig) return null;
  try {
    const config = setupForSignIn(JSON.parse(decryptApiKey(authConfig)) as McpOAuthConfig);
    return JSON.stringify([serverUrl, config.clientId, config.clientSecret, config.tokenAuthMethod ?? null, config.authorizeUrl, config.tokenUrl, config.scopes, config.issuer ?? null, config.revocationUrl ?? null]);
  } catch {
    return null;
  }
}

/**
 * The App's setup put beside a sign-in that still works, at the same address: everything its tokens came with stays where it is, so they are
 * still renewed and taken back with that client at that App's addresses (by an older Orbit too), and the new setup waits in `next` for the
 * sign-in that replaces them. A sign-in page closed half way breaks nothing.
 */
function besideItsTokens(current: string, next: string): string {
  const old = JSON.parse(decryptApiKey(current)) as McpOAuthConfig;
  return encryptApiKey(JSON.stringify({ ...old, next: JSON.parse(decryptApiKey(next)) as McpOAuthConfig }));
}

/** The App's setup for a connection that was signed in once: nothing of the old sign-in comes with it, only that there was one. */
const asSignedInBefore = (setup: string): string => encryptApiKey(JSON.stringify({ ...(JSON.parse(decryptApiKey(setup)) as McpOAuthConfig), signedInBefore: true }));

function sameTokenAddress(a: string | null, b: string | null): boolean {
  try {
    return !!a && !!b && parseOAuthConfig(decryptApiKey(a))?.tokenUrl === parseOAuthConfig(decryptApiKey(b))?.tokenUrl;
  } catch {
    return false;
  }
}

/**
 * A sign-in that has to be made (again) takes the App's address and setup as they are now, when a super admin changed them. A connection that
 * works is left alone, unless its person asked to sign in again (`again`). Written only over what was read: a sign-in finishing in another
 * window at the same moment keeps what it saved. A sign-in that was already under way belongs to the old setup and no longer counts.
 */
async function takeSetupAsItIsNow(connection: AppConnection, entry: { serverUrl: string; authConfig: string | null }, again = false): Promise<AppConnection> {
  const connected = connectedState(connection).connected;
  if ((connected && !again) || setupOf(connection.serverUrl, connection.authConfig) === setupOf(entry.serverUrl, entry.authConfig)) return connection;
  // Tokens are only ever carried where they came from: the same server and the same token address
  const keep = connected && connection.serverUrl === entry.serverUrl && sameTokenAddress(connection.authConfig, entry.authConfig);
  await prisma.appConnection.updateMany({
    where: { id: connection.id, authConfig: connection.authConfig, signInGeneration: connection.signInGeneration },
    data: {
      serverUrl: entry.serverUrl,
      authConfig: keep ? besideItsTokens(connection.authConfig!, entry.authConfig!) : signedInOnce(connection) ? asSignedInBefore(entry.authConfig!) : entry.authConfig,
      signInGeneration: { increment: 1 },
      signInNonce: null,
    },
  });
  return prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } });
}

/** Before a person signs a connection in again: one made with an App's own sign-in, while that is on, takes its address and setup as they are now. */
export async function withSetupAsItIsNow(connection: AppConnection): Promise<AppConnection> {
  if (connection.source !== 'listed' || !connection.catalogKey) return connection;
  // An App's own sign-in, and an App a super admin added that people sign in to (lib/added-apps): both follow the entry as it is now
  const entry = await prisma.appCatalogEntry.findFirst({ where: { key: connection.catalogKey, OR: [{ ownSignIn: true, ownSignInOn: true }, { access: 'signin', enabled: true }] } });
  return entry ? takeSetupAsItIsNow(connection, entry, true) : connection;
}

/**
 * "Connect" on an App whose own sign-in is on: the person's connection with that sign-in (made now, or the one they started before) and the
 * address of the App's sign-in page. Null when this is not the way for them: the App's own sign-in is off, the App is off, or they already
 * connected it the ready-made way.
 */
export async function connectOwnSignIn(
  request: NextRequest,
  ownerId: string,
  key: string,
  returnUrl: string,
): Promise<{ id: string; redirectUrl: string | null; created: boolean } | { failed: string; status: number } | null> {
  const entry = await prisma.appCatalogEntry.findFirst({ where: { key, ownSignIn: true, ownSignInOn: true } });
  if (!entry || !(await resolveOnApp(key))) return null;
  const readyMade = await prisma.appConnection.findFirst({ where: { ownerId, providerToolkit: key } });
  if (readyMade && (await confirmIfPending(readyMade)).providerConfirmedAt) return null;

  const made = await connectFromCatalog(ownerId, key, { ownSignIn: true });
  if (!made) return null;
  const found = await prisma.appConnection.findUnique({ where: { id: made.id } });
  if (!found) return null;
  const connection = await takeSetupAsItIsNow(found, entry);
  if (connectedState(connection).connected) return { id: connection.id, redirectUrl: null, created: false };
  if (!connection.authConfig) return { failed: 'This App’s sign-in is not set up', status: 500 };
  const ticket = await beginConnectionSignIn(connection.id, connection.authConfig);
  if (!ticket) return { failed: SETUP_MOVED, status: 409 };
  const started = startOAuth({
    request,
    oauthConfig: JSON.parse(decryptApiKey(connection.authConfig)),
    serverUrl: connection.serverUrl,
    redirectUrl: returnUrl,
    fallbackPath: '/admin/apps',
    state: { botId: '', serverId: '', connectionId: connection.id, ...ticket, personId: ownerId },
  });
  if (!started.ok) return { failed: started.error, status: started.status };
  return { id: connection.id, redirectUrl: started.authorizeUrl, created: made.created };
}

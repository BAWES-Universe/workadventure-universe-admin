import type { AppConnection, Prisma } from '@prisma/client';
import type { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { beginConnectionSignIn, confirmIfPending, connectedState, SETUP_MOVED } from '@/lib/app-connections';
import { connectFromCatalog } from '@/lib/app-catalog';
import { getOAuthCallbackUrl, validateOAuthCallbackUrl } from '@/lib/oauth-callback';
import { registerClient, type DiscoveryFetch, type FoundSignIn } from '@/lib/mcp/oauth-discovery';
import { signInOf } from '@/lib/mcp/sign-in-of';
import { movingTo, parseOAuthConfig, setupForSignIn, type McpOAuthConfig } from '@/lib/mcp/oauth-token';
import { startOAuth } from '@/lib/mcp/oauth-start';
import { pinnedFetch } from '@/lib/mcp/outbound-guard';
import { createMcpServerSchema } from '@/lib/mcp/server-input';
import { forgetCodesEndedBefore, forgetCodesEndedOf } from '@/lib/app-codes-ended';
import { connectWords, type RefusalReason } from '@/lib/app-demand-words';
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
  | { status: 'changed'; reason: 'changed'; message: string }
  | { status: 'refused'; reason: Exclude<RefusalReason, 'changed'>; message: string };

const isSecure = (address: string): boolean => new URL(address).protocol === 'https:';

/** How a secret typed in by hand is sent: in the form when the App says it takes that, else as a Basic header (RFC 6749 2.3.1, RFC 8414). */
function typedClientMethod(supported: string[] | null, hasSecret: boolean): string | null {
  if (!hasSecret) return supported === null || supported.includes('none') ? 'none' : null;
  if (supported?.includes('client_secret_post')) return 'client_secret_post';
  return supported === null || supported.includes('client_secret_basic') ? 'client_secret_basic' : null;
}

/** Keep the disconnect address and its own method together, on both initial save and rediscovery. */
function disconnectSettings(found: FoundSignIn) {
  if (!found.revocationUrl || !found.publishedAt) return {};
  const authority = new URL(found.tokenUrl);
  const address = new URL(found.revocationUrl);
  if (authority.protocol !== 'https:' || address.origin !== authority.origin || new URL(found.publishedAt).origin !== authority.origin) return {};
  return { revocationUrl: found.revocationUrl, ...(found.revocationAuthMethod ? { revocationAuthMethod: found.revocationAuthMethod } : {}) };
}

/** Every request is made to the address that was checked, and no redirect is followed. */
const fetcher: DiscoveryFetch = (url, init) => pinnedFetch(url, init);

export type PreparedSignIn =
  | { status: 'ok'; authConfig: string }
  | { status: 'insecure' }
  /** No client was typed and the App would not register one. */
  | { status: 'register'; developerUrl: string | null }
  /** The address now finishes sign-ins somewhere else than what was shown. */
  | { status: 'changed'; message: string }
  | { status: 'refused'; reason: Exclude<RefusalReason, 'changed'>; message: string };

type SignInLook =
  /** `unreachable`: something it was asked did not answer just now, so what was not found is not known to be gone. */
  | { status: 'found'; found: FoundSignIn; unreachable: boolean }
  | { status: 'refused'; reason: 'unchecked' | 'no_sign_in' }
  | { status: 'changed' };

/** The sign-in an address has now. */
async function lookForSignIn(serverUrl: string, tokenHost?: string): Promise<SignInLook> {
  let found;
  let unreachable = false;
  try {
    found = await signInOf(serverUrl, fetcher, { onUnreachable: () => (unreachable = true) });
  } catch {
    found = null;
    unreachable = true;
  }
  if (!found) return { status: 'refused', reason: unreachable ? 'unchecked' : 'no_sign_in' };
  // Where sign-ins finish is where the codes go: nothing is kept when it moved since the super admin was shown it
  if (tokenHost && new URL(found.tokenUrl).host !== tokenHost) return { status: 'changed' };
  return { status: 'found', found, unreachable };
}

/**
 * The sign-in setup of an App at an address: found at the address, with the client typed in or one registered there. Used for an App's own
 * sign-in and for an App a super admin adds (lib/added-apps). The answer holds the client's secret: it is encrypted before it is kept.
 */
export async function prepareSignIn(name: string, serverUrl: string, input: { clientId: string; clientSecret: string; acceptInsecure: boolean; tokenHost?: string }): Promise<PreparedSignIn> {
  const look = await lookForSignIn(serverUrl, input.tokenHost);
  if (look.status === 'found') return setUpSignIn(name, serverUrl, look.found, input);
  if (look.status === 'changed') return { status: 'changed', message: connectWords.refusals.changed() };
  return { status: 'refused', reason: look.reason, message: connectWords.refusals[look.reason](name) };
}

/** The setup to keep for a sign-in that was found. */
async function setUpSignIn(name: string, serverUrl: string, found: FoundSignIn, input: { clientId: string; clientSecret: string; acceptInsecure: boolean }): Promise<PreparedSignIn> {
  const refused = (reason: 'no_return' | 'unusable'): PreparedSignIn => ({ status: 'refused', reason, message: connectWords.refusals[reason](name) });
  if ((!isSecure(found.authorizeUrl) || !isSecure(found.tokenUrl)) && !input.acceptInsecure) return { status: 'insecure' };

  let client: { clientId: string; clientSecret: string | null; authMethod: string } | null;
  if (input.clientId) {
    const authMethod = typedClientMethod(found.authMethodsSupported, !!input.clientSecret);
    if (!authMethod) return refused('unusable');
    client = { clientId: input.clientId, clientSecret: input.clientSecret || null, authMethod };
  } else {
    const callbackUrl = getOAuthCallbackUrl();
    if (!callbackUrl || validateOAuthCallbackUrl(callbackUrl)) return refused('no_return');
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
    ...disconnectSettings(found),
    // Typed in by a super admin: told when the App stops accepting it, with where new ones are made (lib/app-codes-ended.ts)
    ...(input.clientId ? { byHand: true, developerUrl: found.documentationUrl } : {}),
  });
  const setup = createMcpServerSchema.safeParse({ name, serverUrl, authType: 'oauth', authConfig });
  if (!setup.success) return refused('unusable');
  return { status: 'ok', authConfig };
}

export async function saveOwnSignIn(input: SaveOwnSignIn): Promise<SaveOutcome> {
  const app = await resolveApp(input.key);
  if (!offered(app)) return { status: 'unknown_app' };
  const saved = async (): Promise<SaveOutcome> => {
    const view = await readOwnSignIn(input.key);
    return view ? { status: 'saved', view } : { status: 'unknown_app' };
  };
  const refused = (reason: Exclude<RefusalReason, 'changed'>): SaveOutcome => ({ status: 'refused', reason, message: connectWords.refusals[reason](app.name) });
  const changed: SaveOutcome = { status: 'changed', reason: 'changed', message: connectWords.refusals.changed() };

  if (!input.on) {
    // Kept even where nothing was saved yet: a first save still asking the address then finds the App's row, and leaves this choice
    await prisma.appCatalogEntry.createMany({
      data: [{ key: input.key, name: app.name, blurb: (app.blurb || app.name).slice(0, 200), serverUrl: '', authType: 'oauth', enabled: false, ownSignIn: true, ownSignInOn: false }],
      skipDuplicates: true,
    });
    await prisma.appCatalogEntry.updateMany({ where: { key: input.key, ownSignIn: true }, data: { ownSignInOn: false } });
    return saved();
  }

  const existing = await prisma.appCatalogEntry.findUnique({ where: { key: input.key } });
  if (existing && !existing.ownSignIn) return refused('own_list');

  const serverUrl = input.serverUrl?.trim() ?? '';
  const address = createMcpServerSchema.safeParse({ name: app.name, serverUrl, authType: 'none' });
  if (!address.success) return refused('not_public');
  const clientId = input.clientId?.trim() ?? '';
  const clientSecret = input.clientSecret?.trim() ?? '';
  if (clientSecret && !clientId) return refused('client_id');

  const sameAddress = existing?.serverUrl === serverUrl;
  // Asked once for each new address: one already saved was chosen before
  if (!sameAddress && !isSecure(serverUrl) && !input.acceptInsecure) return { status: 'insecure' };

  const look = await lookForSignIn(serverUrl, input.tokenHost);
  if (look.status !== 'found') return look.status === 'changed' ? changed : refused(look.reason);
  const { found, unreachable } = look;
  // The same address with nothing typed keeps the sign-in it has, so turning it off and on again registers nothing new, as long as the
  // address still signs in at the same places
  if (existing && sameAddress && !clientId && signsInAt(existing.authConfig, found)) {
    // Refreshed only from a look that got every answer: what was not reached just now is not taken for gone
    const refreshed = unreachable ? null : withWhatItSaysNow(existing.authConfig!, found);
    if (refreshed && !createMcpServerSchema.safeParse({ name: app.name, serverUrl, authType: 'oauth', authConfig: refreshed }).success) return refused('unusable');
    // Written only over what was read: codes or a link saved while the address was being asked stay
    const { count } = await prisma.appCatalogEntry.updateMany({
      where: { key: input.key, updatedAt: existing.updatedAt },
      data: { ownSignInOn: true, ...(refreshed ? { authConfig: encryptApiKey(refreshed) } : {}) },
    });
    return count ? saved() : changed;
  }

  const prepared = await setUpSignIn(app.name, serverUrl, found, { clientId, clientSecret, acceptInsecure: !!input.acceptInsecure });
  if (prepared.status === 'insecure') return { status: 'insecure' };
  if (prepared.status === 'refused') return refused(prepared.reason);
  if (prepared.status === 'changed') return changed;
  if (prepared.status === 'register') return { status: 'register', developerUrl: prepared.developerUrl, message: `${app.name} wants Universe to register first.` };
  const { authConfig } = prepared;

  const data = { name: app.name, serverUrl, authType: 'oauth', authConfig: encryptApiKey(authConfig), enabled: false, ownSignIn: true, ownSignInOn: true };
  const typed = clientId ? { clientId, clientSecret: clientSecret || null, tokenUrl: found.tokenUrl } : null;
  // Written only over what was read: the address was asked for a while, and a choice saved meanwhile stays. Together with what was said
  // about codes, so that a save that does not happen leaves it as it was
  const written = await prisma
    .$transaction(async (tx) => {
      if (existing) {
        const { count } = await tx.appCatalogEntry.updateMany({ where: { key: input.key, updatedAt: existing.updatedAt }, data });
        if (!count) return false;
      } else {
        await tx.appCatalogEntry.create({ data: { ...data, key: input.key, blurb: (app.blurb || app.name).slice(0, 200) } });
      }
      if (typed) {
        await forgetCodesEndedOf(input.key, typed, tx);
        await forgetCodesEndedBefore(input.key, typed, tx);
      }
      return true;
    })
    .catch((error: unknown) => {
      // Someone made the App's entry meanwhile
      if (!existing && (error as { code?: string }).code === 'P2002') return false;
      throw error;
    });
  if (!written) return changed;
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

/** A kept setup with what the address says about its sign-in now, the client as it was, as it is written before encrypting. Null when nothing differs. */
function withWhatItSaysNow(authConfig: string, found: FoundSignIn): string | null {
  const kept = JSON.parse(decryptApiKey(authConfig)) as McpOAuthConfig;
  const rest: McpOAuthConfig = { ...kept };
  delete rest.issuer;
  delete rest.revocationUrl;
  delete rest.revocationAuthMethod;
  const now: McpOAuthConfig = {
    ...rest,
    ...(found.issuer ? { issuer: found.issuer } : {}),
    scopes: (found.scopesSupported ?? []).join(' '),
    scopesSupported: found.scopesSupported,
    ...disconnectSettings(found),
  };
  // As it is stored, so that a field left out and one that is empty read the same
  const same = (a: McpOAuthConfig) => JSON.stringify(Object.entries(JSON.parse(JSON.stringify(a)) as object).sort(([x], [y]) => x.localeCompare(y)));
  return same(now) === same(kept) ? null : JSON.stringify(now);
}

/** What makes a sign-in: the address, the client and where the person is sent. Never the tokens. */
function setupOf(serverUrl: string, authConfig: string | null): string | null {
  if (!authConfig) return null;
  try {
    const kept = JSON.parse(decryptApiKey(authConfig)) as McpOAuthConfig;
    const config = setupForSignIn(kept);
    return JSON.stringify([movingTo(kept) ?? serverUrl, config.clientId, config.clientSecret, config.tokenAuthMethod ?? null, config.authorizeUrl, config.tokenUrl, config.scopes, config.issuer ?? null, config.revocationUrl ?? null, config.revocationAuthMethod ?? null]);
  } catch {
    return null;
  }
}

/**
 * The App's setup put beside a sign-in that still works: everything its tokens came with stays where it is, so they are still used, renewed
 * and taken back with that client at those addresses (by an older Orbit too), and the new setup waits in `next` for the sign-in that
 * replaces them, with the App's new address when it has one. A sign-in page closed half way breaks nothing.
 */
function besideItsTokens(current: string, next: string, movedTo: string | null): string {
  const old = JSON.parse(decryptApiKey(current)) as McpOAuthConfig;
  const waiting = JSON.parse(decryptApiKey(next)) as McpOAuthConfig;
  return encryptApiKey(JSON.stringify({ ...old, next: { ...waiting, ...(movedTo ? { serverUrl: movedTo } : {}) } }));
}

/**
 * The address a sign-in that waits beside working tokens moves its connection to. Only one a super admin saved for that App is taken: the
 * settings of a connection someone added themselves can name anything.
 */
export async function movedSignInAddress(connection: { catalogKey?: string | null; authConfig: string | null }, db: Pick<Prisma.TransactionClient, 'appCatalogEntry'> = prisma): Promise<string | null> {
  if (!connection.catalogKey || !connection.authConfig) return null;
  let moved: string | null;
  try {
    moved = movingTo(JSON.parse(decryptApiKey(connection.authConfig)) as McpOAuthConfig);
  } catch {
    return null;
  }
  if (!moved) return null;
  return (await db.appCatalogEntry.count({ where: { key: connection.catalogKey, serverUrl: moved, OR: [{ ownSignIn: true }, { access: 'signin' }] } })) ? moved : null;
}

/** The App's setup for a connection that was signed in once: nothing of the old sign-in comes with it, only that there was one. */
const asSignedInBefore = (setup: string): string => encryptApiKey(JSON.stringify({ ...(JSON.parse(decryptApiKey(setup)) as McpOAuthConfig), signedInBefore: true }));

/**
 * A sign-in that has to be made (again) takes the App's address and setup as they are now, when a super admin changed them. A connection that
 * works is left alone, unless its person asked to sign in again (`again`). Written only over what was read: a sign-in finishing in another
 * window at the same moment keeps what it saved. A sign-in that was already under way belongs to the old setup and no longer counts.
 */
async function takeSetupAsItIsNow(connection: AppConnection, key: string, again = false): Promise<AppConnection> {
  const connected = connectedState(connection).connected;
  if (connected && !again) return connection;
  return prisma.$transaction(async (tx) => {
    // The App's row is held while its setup is read and written here: a save made at the same moment comes before or after, never between
    await tx.$queryRaw`SELECT 1 FROM app_catalog_entries WHERE key = ${key} FOR SHARE`;
    // An App's own sign-in, and an App a super admin added that people sign in to (lib/added-apps)
    const entry = await tx.appCatalogEntry.findFirst({ where: { key, OR: [{ ownSignIn: true, ownSignInOn: true }, { access: 'signin', enabled: true }] } });
    if (!entry) {
      // Turned off since: what waits for an address the App no longer has can never finish, so it goes, and the sign-in is made where
      // the connection is
      const kept = connection.authConfig ? parseOAuthConfig(decryptApiKey(connection.authConfig)) : null;
      if (!kept || !movingTo(kept) || (await movedSignInAddress(connection, tx))) return connection;
      delete kept.next;
      await tx.appConnection.updateMany({
        where: { id: connection.id, authConfig: connection.authConfig, signInGeneration: connection.signInGeneration },
        data: { authConfig: encryptApiKey(JSON.stringify(kept)), signInGeneration: { increment: 1 }, signInNonce: null },
      });
      return tx.appConnection.findUniqueOrThrow({ where: { id: connection.id } });
    }
    if (setupOf(connection.serverUrl, connection.authConfig) === setupOf(entry.serverUrl, entry.authConfig)) return connection;
    // Tokens are only ever carried where they came from: what works stays at its own address until the new sign-in replaces it
    const setup = connected
      ? { authConfig: besideItsTokens(connection.authConfig!, entry.authConfig!, entry.serverUrl === connection.serverUrl ? null : entry.serverUrl) }
      : { serverUrl: entry.serverUrl, authConfig: signedInOnce(connection) ? asSignedInBefore(entry.authConfig!) : entry.authConfig };
    await tx.appConnection.updateMany({
      where: { id: connection.id, authConfig: connection.authConfig, signInGeneration: connection.signInGeneration },
      data: { ...setup, signInGeneration: { increment: 1 }, signInNonce: null },
    });
    return tx.appConnection.findUniqueOrThrow({ where: { id: connection.id } });
  });
}

/** Before a person signs a connection in again: one made with an App's own sign-in, while that is on, takes its address and setup as they are now. */
export async function withSetupAsItIsNow(connection: AppConnection): Promise<AppConnection> {
  if (connection.source !== 'listed' || !connection.catalogKey) return connection;
  return takeSetupAsItIsNow(connection, connection.catalogKey, true);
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
  const connection = await takeSetupAsItIsNow(found, key);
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

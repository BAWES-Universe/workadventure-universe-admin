import type { AppConnection } from '@prisma/client';
import type { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { beginConnectionSignIn, confirmIfPending, connectedState } from '@/lib/app-connections';
import { connectFromCatalog } from '@/lib/app-catalog';
import { getOAuthCallbackUrl, validateOAuthCallbackUrl } from '@/lib/oauth-callback';
import { findSignIn, registerClient, type DiscoveryFetch } from '@/lib/mcp/oauth-discovery';
import { startOAuth } from '@/lib/mcp/oauth-start';
import { pinnedFetch } from '@/lib/mcp/outbound-guard';
import { createMcpServerSchema } from '@/lib/mcp/server-input';
import { resolveApp, resolveOnApp, type ResolvedApp } from '@/lib/provider-apps/resolve';

/**
 * An App of the directory that signs people in on its own, chosen by a super admin on "Apps: use and demand" when we have the details and it
 * works better than the ready-made way. It is kept as an entry of the list a super admin keeps (`own_sign_in`), under the App's own key:
 *
 * - new sign-ins go to the App's own address; a person who already connected the App the ready-made way keeps that connection;
 * - turned off again, the entry stays (not enabled), so the people who signed in that way keep theirs and still see it as theirs;
 * - a person reaches it from the App's own page, never as a second App under "Connect another".
 */

/** GitHub signs in through Universe's own GitHub App, which has its own panel. */
const NOT_OFFERED = new Set(['github']);

const offered = (app: ResolvedApp | null): app is ResolvedApp => !!app && !NOT_OFFERED.has(app.key) && app.baseConnect !== 'none';

export interface OwnSignIn {
  on: boolean;
  serverUrl: string;
}

/** Of these App keys, the ones that have their own sign-in now, or had it (`on: false`). */
export async function ownSignIns(keys: readonly string[]): Promise<Map<string, OwnSignIn>> {
  if (keys.length === 0) return new Map();
  const entries = await prisma.appCatalogEntry.findMany({ where: { ownSignIn: true, key: { in: [...keys] } }, select: { key: true, serverUrl: true, enabled: true } });
  return new Map(entries.map((entry) => [entry.key, { on: entry.enabled, serverUrl: entry.serverUrl }]));
}

/** Every App that has its own sign-in on now. */
export async function ownSignInKeys(): Promise<string[]> {
  return (await prisma.appCatalogEntry.findMany({ where: { ownSignIn: true, enabled: true }, select: { key: true } })).map((entry) => entry.key);
}

/**
 * Which of a person's connections of one App counts, when the App has (or had) its own sign-in. A ready-made one they finished signing in
 * to stays theirs. Else the one made with the App's own sign-in. A ready-made sign-in that was never finished counts for nothing while the
 * App's own sign-in is on, so their next try goes the new way.
 */
export function theirConnection<T extends AppConnection>(own: Pick<OwnSignIn, 'on'> | undefined, readyMade: T | undefined, ownMade: T | undefined): T | undefined {
  if (!own) return readyMade;
  if (readyMade?.providerConfirmedAt) return readyMade;
  if (ownMade) {
    const state = connectedState(ownMade);
    if (own.on || state.connected || state.reconnectRequired) return ownMade;
  }
  return own.on ? undefined : readyMade;
}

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
  return { available: offered(app), name: app.name, on: !!mine?.enabled, address: mine?.serverUrl ?? '', hasClient: !!mine?.authConfig };
}

export interface SaveOwnSignIn {
  key: string;
  on: boolean;
  serverUrl?: string;
  clientId?: string;
  clientSecret?: string;
  /** The super admin was told the address is not secure and chose to use it. */
  acceptInsecure?: boolean;
}

export type SaveOutcome =
  | { status: 'saved'; view: OwnSignInView }
  | { status: 'unknown_app' }
  /** Not https: nothing is saved until the super admin chooses. */
  | { status: 'insecure' }
  | { status: 'refused'; message: string };

const isSecure = (address: string): boolean => new URL(address).protocol === 'https:';

/** Every request is made to the address that was checked, and no redirect is followed. */
const fetcher: DiscoveryFetch = (url, init) => pinnedFetch(url, init);

export async function saveOwnSignIn(input: SaveOwnSignIn): Promise<SaveOutcome> {
  const app = await resolveApp(input.key);
  if (!offered(app)) return { status: 'unknown_app' };
  const saved = async (): Promise<SaveOutcome> => {
    const view = await readOwnSignIn(input.key);
    return view ? { status: 'saved', view } : { status: 'unknown_app' };
  };
  const refused = (message: string): SaveOutcome => ({ status: 'refused', message });

  if (!input.on) {
    await prisma.appCatalogEntry.updateMany({ where: { key: input.key, ownSignIn: true }, data: { enabled: false } });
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

  // The same address with nothing typed keeps the sign-in it has, so turning it off and on again registers nothing new
  if (existing && sameAddress && !clientId && existing.authConfig) {
    await prisma.appCatalogEntry.update({ where: { key: input.key }, data: { enabled: true } });
    return saved();
  }

  let found;
  try {
    found = await findSignIn(serverUrl, fetcher);
  } catch {
    found = null;
  }
  if (!found) return refused(`We couldn’t find a sign-in at this address. Check it in ${app.name}’s help pages.`);
  if ((!isSecure(found.authorizeUrl) || !isSecure(found.tokenUrl)) && !input.acceptInsecure) return { status: 'insecure' };

  let client: { clientId: string; clientSecret: string | null } | null = clientId ? { clientId, clientSecret: clientSecret || null } : null;
  if (!client) {
    const callbackUrl = getOAuthCallbackUrl();
    if (!callbackUrl || validateOAuthCallbackUrl(callbackUrl)) return refused('Orbit’s own address isn’t set up for sign-ins, so nothing can be connected yet.');
    client = await registerClient(serverUrl, found, callbackUrl, fetcher);
  }
  if (!client) return refused(`${app.name} needs a Client ID. Add it under Advanced.`);

  const scopes = found.scopesSupported ?? [];
  const authConfig = JSON.stringify({
    clientId: client.clientId,
    ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
    authorizeUrl: found.authorizeUrl,
    tokenUrl: found.tokenUrl,
    scopes: scopes.join(' '),
    scopesSupported: found.scopesSupported,
    ...(found.revocationUrl ? { revocationUrl: found.revocationUrl } : {}),
  });
  const setup = createMcpServerSchema.safeParse({ name: app.name, serverUrl, authType: 'oauth', authConfig });
  if (!setup.success) return refused(`The sign-in ${app.name} described can’t be used. Check the address.`);

  const data = { name: app.name, serverUrl, authType: 'oauth', authConfig: encryptApiKey(authConfig), enabled: true, ownSignIn: true };
  await prisma.appCatalogEntry.upsert({
    where: { key: input.key },
    create: { ...data, key: input.key, blurb: (app.blurb || app.name).slice(0, 200) },
    update: data,
  });
  return saved();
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
  const entry = await prisma.appCatalogEntry.findFirst({ where: { key, ownSignIn: true, enabled: true } });
  if (!entry || !(await resolveOnApp(key))) return null;
  const readyMade = await prisma.appConnection.findFirst({ where: { ownerId, providerToolkit: key } });
  if (readyMade && (await confirmIfPending(readyMade)).providerConfirmedAt) return null;

  const made = await connectFromCatalog(ownerId, key);
  if (!made) return null;
  let connection = await prisma.appConnection.findUnique({ where: { id: made.id } });
  if (!connection) return null;
  const state = connectedState(connection);
  if (state.connected) return { id: connection.id, redirectUrl: null, created: false };
  // A sign-in that was started and never finished takes the address and sign-in as they are now
  if (!made.created && !state.reconnectRequired && !connection.signInLostAt) {
    connection = await prisma.appConnection.update({ where: { id: connection.id }, data: { serverUrl: entry.serverUrl, authConfig: entry.authConfig } });
  }
  if (!connection.authConfig) return { failed: 'This App’s sign-in is not set up', status: 500 };
  const started = startOAuth({
    request,
    oauthConfig: JSON.parse(decryptApiKey(connection.authConfig)),
    serverUrl: connection.serverUrl,
    redirectUrl: returnUrl,
    fallbackPath: '/admin/apps',
    state: { botId: '', serverId: '', connectionId: connection.id, ...(await beginConnectionSignIn(connection.id)), personId: ownerId },
  });
  if (!started.ok) return { failed: started.error, status: started.status };
  return { id: connection.id, redirectUrl: started.authorizeUrl, created: made.created };
}

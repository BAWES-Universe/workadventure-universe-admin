import type { AppConnection } from '@prisma/client';
import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { parseOAuthConfig } from '@/lib/mcp/oauth-token';

/**
 * What the lists of Apps read about Apps that have their own sign-in (lib/app-own-sign-in.ts). Kept apart from the saving and the signing
 * in: the lists are themselves read by lib/app-connections.ts, so nothing here may import it.
 */

export interface OwnSignIn {
  on: boolean;
  serverUrl: string;
  /** The App's address, its sign-in page and where the sign-in is exchanged are all https. */
  secure: boolean;
}

const https = (address: string | null | undefined): boolean => !!address && /^https:\/\//i.test(address.trim());

function allHttps(serverUrl: string, authConfig: string | null): boolean {
  if (!https(serverUrl) || !authConfig) return false;
  try {
    const config = parseOAuthConfig(decryptApiKey(authConfig));
    return https(config?.authorizeUrl) && https(config?.tokenUrl);
  } catch {
    return false;
  }
}

/** Whether an App can be given its own sign-in: one that needs a sign-in. GitHub signs in through Universe's own GitHub App, which has its own panel. */
export const canSignInItsOwnWay = (app: { key: string; baseConnect: string }): boolean => app.key !== 'github' && app.baseConnect !== 'none';

/** A row with no address is only an off choice made before anything was saved: that App never had its own sign-in. */
const HAS_OR_HAD = { ownSignIn: true, serverUrl: { not: '' } };

/** Of these App keys, the ones that have their own sign-in now, or had it (`on: false`). */
export async function ownSignIns(keys: readonly string[]): Promise<Map<string, OwnSignIn>> {
  if (keys.length === 0) return new Map();
  const entries = await prisma.appCatalogEntry.findMany({ where: { ...HAS_OR_HAD, key: { in: [...keys] } }, select: { key: true, serverUrl: true, ownSignInOn: true, authConfig: true } });
  return new Map(entries.map((entry) => [entry.key, { on: entry.ownSignInOn, serverUrl: entry.serverUrl, secure: allHttps(entry.serverUrl, entry.authConfig) }]));
}

/** What a person is told before they connect: where the App's own sign-in goes. Nothing while it is off. */
export function ownSignInWords(own: OwnSignIn | undefined): { host: string; secure: boolean } | undefined {
  if (!own?.on) return undefined;
  return { host: new URL(own.serverUrl).host, secure: own.secure };
}

/** Whether this App key has (or had) its own sign-in. */
export async function hasOwnSignIn(key: string): Promise<boolean> {
  return (await prisma.appCatalogEntry.count({ where: { ...HAS_OR_HAD, key } })) > 0;
}

/** Every App that has its own sign-in, on or off. */
export async function ownSignInAppKeys(): Promise<Set<string>> {
  return new Set((await prisma.appCatalogEntry.findMany({ where: HAS_OR_HAD, select: { key: true } })).map((entry) => entry.key));
}

/** Every App that has its own sign-in on now. */
export async function ownSignInKeys(): Promise<string[]> {
  return (await prisma.appCatalogEntry.findMany({ where: { ownSignIn: true, ownSignInOn: true }, select: { key: true } })).map((entry) => entry.key);
}

/** The person finished its sign-in at some time, whether or not it still works. */
export function signedInOnce(connection: AppConnection): boolean {
  if (!connection.authConfig) return false;
  try {
    const config = parseOAuthConfig(decryptApiKey(connection.authConfig));
    // A renewal that failed for good takes the tokens away and leaves its mark; a setup that replaced them leaves `signedInBefore`
    return !!(config?.accessToken || config?.reconnectRequired || config?.signedInBefore);
  } catch {
    return false;
  }
}

/**
 * Which of a person's connections of one App counts, when the App has (or had) its own sign-in. A ready-made one they finished signing in
 * to stays theirs. Else the one made with the App's own sign-in. A ready-made sign-in that was never finished counts for nothing while the
 * App's own sign-in is on, so their next try goes the new way.
 */
export function theirConnection<T extends AppConnection>(own: Pick<OwnSignIn, 'on'> | undefined, readyMade: T | undefined, ownMade: T | undefined): T | undefined {
  if (!own) return readyMade;
  if (readyMade?.providerConfirmedAt) return readyMade;
  if (ownMade && (own.on || signedInOnce(ownMade))) return ownMade;
  return own.on ? undefined : readyMade;
}

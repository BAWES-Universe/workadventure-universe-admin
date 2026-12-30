import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { connectedState } from '@/lib/app-connections';
import { codesEnded, typedInByHand } from '@/lib/app-codes-ended';
import { adapterIsOn } from '@/lib/app-adapter';
import { readOwnSignIn, type OwnSignInView } from '@/lib/app-own-sign-in';
import { sealRegisterHelp, universeToRegister } from '@/lib/app-register-help';
import type { DiscoveryFetch } from '@/lib/mcp/oauth-discovery';
import { signInOf } from '@/lib/mcp/sign-in-of';
import { findMcpLink } from '@/lib/mcp/find-link';
import { pinnedFetch } from '@/lib/mcp/outbound-guard';
import { sameSite } from '@/lib/mcp/sites';
import { createMcpServerSchema } from '@/lib/mcp/server-input';
import { resolveApp } from '@/lib/provider-apps/resolve';
import { logoPath } from '@/lib/provider-apps/directory';

/**
 * The super admin's page of one App: "How should people's accounts connect?" (app/admin/ai-providers/apps/[key]). Read-only: what is chosen,
 * how many people have it, what the ready-made way has been used for, and a check of an address. Choosing is lib/app-own-sign-in.ts.
 */

export interface ConnectPageView extends OwnSignInView {
  logo: string | null;
  /** People who have it connected now, either way. */
  connected: number;
  /** Uses through the ready-made way since the month began (UTC). */
  uses: number;
  /** What the ready-made way can do, from its list of actions; null while that list is not known. */
  actions: 'changes' | 'reads' | null;
  /** The ready-made way can be picked and is up. */
  readyMadeOn: boolean;
  /** The ready-made way wants a one-time setup by a super admin first. */
  readyMadeNeedsSetup: boolean;
  /** The App's own sign-in runs on codes a super admin typed in. */
  typedIn: boolean;
  /** The App stopped accepting the codes a super admin gave it: new ones are asked for here. */
  codesEnded: { developerUrl: string | null; help: string } | null;
  /** What an App that wants Universe to register first is given. */
  register: { name: string; logo: string | null; returnAddress: string | null };
}

async function connectedPeople(key: string): Promise<number> {
  const rows = await prisma.appConnection.findMany({
    where: { ownerId: { not: null }, OR: [{ providerToolkit: key, providerConfirmedAt: { not: null } }, { source: 'listed', catalogKey: key }] },
  });
  return new Set(rows.filter((row) => connectedState(row).connected).map((row) => row.ownerId)).size;
}

async function usesThisMonth(key: string, now: Date): Promise<number> {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const rows = await prisma.$queryRaw<{ uses: bigint }[]>(Prisma.sql`
    SELECT COALESCE(SUM(quantity), 0)::bigint AS uses FROM meter_events
    WHERE kind = 'app_use' AND quantity > 0 AND detail->>'toolkit' = ${key} AND COALESCE(detail->>'provider', 'composio') = 'composio'
      AND occurred_at >= ${from} AND occurred_at <= ${now}`);
  return Number(rows[0]?.uses ?? 0);
}

async function readyMadeActions(key: string): Promise<'changes' | 'reads' | null> {
  const headings = await prisma.appAction.findMany({ where: { toolkit: key.toLowerCase() }, distinct: ['heading'], select: { heading: true } });
  if (headings.length === 0) return null;
  return headings.some((row) => row.heading !== 'looksUp') ? 'changes' : 'reads';
}

export async function readConnectPage(key: string, now: Date = new Date()): Promise<ConnectPageView | null> {
  const [view, app] = await Promise.all([readOwnSignIn(key), resolveApp(key)]);
  if (!view || !app || !view.available) return null;
  const [connected, uses, actions, kept] = await Promise.all([connectedPeople(key), usesThisMonth(key, now), readyMadeActions(key), prisma.appCatalogEntry.findFirst({ where: { key, ownSignIn: true }, select: { authConfig: true } })]);
  // Codes typed in are kept while the sign-in is off, and used again when it is turned on; that they ended is said only while it is on
  const ended = view.on ? await codesEnded(key, kept?.authConfig ?? null) : null;
  return {
    ...view,
    logo: app.logoUrl ? logoPath(key) : null,
    connected,
    uses,
    actions,
    readyMadeOn: adapterIsOn() && app.enabled,
    readyMadeNeedsSetup: app.connect === 'setup',
    typedIn: typedInByHand(kept?.authConfig ?? null),
    codesEnded: ended ? { ...ended, help: sealRegisterHelp(key, ended.developerUrl) } : null,
    register: universeToRegister(),
  };
}

/** Where the sign-in of a checked link goes: shown before the link is used or a secret is sent. */
interface SignInAt {
  serverUrl: string;
  /** The host that gets each sign-in's code, and the client secret. */
  tokenHost: string;
  /** That host is of another site than the sign-in page. */
  tokenElsewhere: boolean;
  checkedAt: string;
}

export type ConnectCheck =
  /** The address has a sign-in and takes Universe by itself (or a client is already kept for it). */
  | (SignInAt & { status: 'works' })
  /** It has a sign-in, and wants Universe registered at the App first. */
  | (SignInAt & { status: 'register'; developerUrl: string | null; help: string })
  | { status: 'none'; reason: 'no_link' | 'no_sign_in' | 'takes_key' | 'not_public' };

/** Every request is made to the address that was checked, and no redirect is followed. */
const fetcher: DiscoveryFetch = (url, init) => pinnedFetch(url, init);

/** A link has a path to it (or an mcp. host); a website is looked up for its link. */
function looksLikeALink(typed: string): boolean {
  try {
    const url = new URL(typed);
    return url.pathname !== '/' || url.hostname.startsWith('mcp.');
  } catch {
    return false;
  }
}

/**
 * Checks a website or MCP link for an App, without registering anything or saving anything. 'unavailable' when something it had to ask did
 * not answer: then nothing is said about the address.
 */
export async function checkConnectAddress(key: string, typed: string, now: Date = new Date()): Promise<ConnectCheck | 'unavailable' | null> {
  const app = await resolveApp(key);
  if (!app) return null;
  let serverUrl = typed.trim();
  // The address already saved for this App is a link, however it is written: it is checked as it is, not searched
  const saved = await prisma.appCatalogEntry.findFirst({ where: { key, ownSignIn: true, serverUrl } });
  const searched = !saved && !looksLikeALink(serverUrl);
  if (searched) {
    const link = await findMcpLink(serverUrl);
    if (link.status === 'refused') return { status: 'none', reason: 'not_public' };
    if (link.status === 'not_found') return { status: 'none', reason: 'no_link' };
    if (link.status === 'found' && link.auth === 'key') return { status: 'none', reason: 'takes_key' };
    serverUrl = link.serverUrl;
  }
  if (!createMcpServerSchema.safeParse({ name: app.name, serverUrl, authType: 'none' }).success) return { status: 'none', reason: 'not_public' };

  let unreachable = false;
  const signInAt = (address: string) =>
    signInOf(address, fetcher, { onUnreachable: () => (unreachable = true) }).catch(() => {
      unreachable = true;
      return null;
    });
  let found = await signInAt(serverUrl);
  // A page of a website has a path too (/pricing): with no sign-in there, the site's link is looked for
  if (!found && !saved && !searched) {
    const link = await findMcpLink(serverUrl);
    if (link.status === 'found' && link.foundBy !== 'given') {
      if (link.auth === 'key') return { status: 'none', reason: 'takes_key' };
      serverUrl = link.serverUrl;
      unreachable = false;
      found = await signInAt(serverUrl);
    }
  }
  if (!found) return unreachable ? 'unavailable' : { status: 'none', reason: 'no_sign_in' };

  const at = { serverUrl, tokenHost: new URL(found.tokenUrl).host, tokenElsewhere: !sameSite(found.authorizeUrl, found.tokenUrl), checkedAt: now.toISOString() };
  const kept = await prisma.appCatalogEntry.findFirst({ where: { key, ownSignIn: true, serverUrl, authConfig: { not: null } } });
  if (kept || found.registrationEndpoint) return { status: 'works', ...at };
  return { status: 'register', ...at, developerUrl: found.documentationUrl, help: sealRegisterHelp(key, found.documentationUrl, now.getTime()) };
}

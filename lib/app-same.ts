import type { AppConnection } from '@prisma/client';
import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { parseOAuthConfig, isReconnectRequired, refreshBlockedReason } from '@/lib/mcp/oauth-token';

/**
 * A name or a registrable address can suggest an App match. This is never evidence
 * about the identity of the user, the workspace or the authenticity of an address.
 * Candidates match when:
 *  - their names are the same, read loosely ("Google Calendar", "google_calendar" and "googlecalendar" are one), or
 *  - the other App's key or name is the name the own App's address is registered under ("https://mcp.exa.ai/mcp" is Exa, "api.tavily.com" is
 *    Tavily). Only that one whole name counts: never a part of the host before it ("slack.mycorp.com" is mycorp, not Slack), never a part of
 *    a name with a hyphen ("linear-algebra.example.com" is example), never the address's ending, a word every address has ("mcp", "api") or a
 *    name shorter than 3 letters. An address on a hosting service ("my-tool.vercel.app", "user.github.io", "x.supabase.co") is registered
 *    under the name before the service's, never the service's own ("mytool", not Vercel).
 */

/** A name read loosely: lower case, letters and digits only. */
export const looseName = (value: string | null | undefined): string => (value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

const SAYS_NOTHING = new Set(['www', 'api', 'apis', 'mcp', 'app', 'apps', 'server', 'servers', 'service', 'services', 'gateway', 'com', 'net', 'org', 'edge', 'remote', 'cloud']);
const SHORTEST_WORD = 3;

/** Endings of two parts (".co.uk", ".com.kw"): the name an address is registered under is the part before both. */
const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go']);

/** Hosting services: an address under one of these is registered under the name before it, never the service's own. */
const HOSTED = [
  'vercel.app', 'netlify.app', 'github.io', 'gitlab.io', 'supabase.co', 'supabase.in', 'herokuapp.com', 'onrender.com', 'up.railway.app', 'railway.app',
  'fly.dev', 'workers.dev', 'pages.dev', 'trycloudflare.com', 'glitch.me', 'repl.co', 'replit.app', 'replit.dev', 'ngrok.app', 'ngrok.io', 'ngrok-free.app', 'ngrok.dev',
  'azurewebsites.net', 'cloudfunctions.net', 'appspot.com', 'run.app', 'amazonaws.com', 'on.aws', 'deno.dev', 'modal.run', 'smithery.ai', 'web.app', 'firebaseapp.com',
  'pipedream.net', 'val.run', 'vercel.sh', 'koyeb.app', 'northflank.app', 'azurecontainerapps.io', 'cloudrun.dev', 'hf.space',
];

/** The name an address is registered under, read loosely, as the only word of it that can name an App ([] when it names nothing). */
export function addressWords(address: string | null | undefined): string[] {
  let host: string;
  try {
    host = new URL(address ?? '').hostname.toLowerCase();
  } catch {
    return [];
  }
  // A bare address (an IP, localhost) names nothing
  if (!host.includes('.') || /^[0-9.]+$/.test(host) || host.startsWith('[')) return [];
  const labels = host.split('.');
  // On a hosting service the person's own name is the part right before the service's (and the deeper parts of a cloud's address say nothing)
  const hosted = HOSTED.find((suffix) => host.endsWith(`.${suffix}`));
  const ending = hosted
    ? hosted.split('.').length
    : labels.length >= 3 && labels[labels.length - 1].length === 2 && SECOND_LEVEL.has(labels[labels.length - 2])
      ? 2
      : 1;
  if (labels.length <= ending) return [];
  const registered = looseName(labels[labels.length - 1 - ending]);
  return registered.length >= SHORTEST_WORD && !SAYS_NOTHING.has(registered) ? [registered] : [];
}

export interface OwnAppLike {
  name: string;
  serverUrl: string | null;
}

export interface OtherAppLike {
  /** The App's key (a ready-made App's toolkit, a listed App's key). */
  key?: string | null;
  name?: string | null;
}

/** The own App and the other one are the same App. */
export function sameApp(own: OwnAppLike, other: OtherAppLike): boolean {
  const names = [looseName(other.key), looseName(other.name)].filter((name) => name.length > 0);
  if (names.length === 0) return false;
  const ownName = looseName(own.name);
  if (ownName && names.includes(ownName)) return true;
  const words = addressWords(own.serverUrl);
  return names.some((name) => name.length >= SHORTEST_WORD && words.includes(name));
}

/** The App costs Universe nothing: the person's own link, a listed App they signed in to, or their own key. */
export const isOwnApp = (connection: Pick<AppConnection, 'source' | 'kind'> | null | undefined): boolean =>
  !!connection && (connection.kind === 'direct' || ((connection.kind ?? 'mcp') === 'mcp' && (connection.source === 'link' || connection.source === 'listed')));

/** A ready-made App (paid for by Universe at the provider's rate). */
export const isReadyMade = (connection: Pick<AppConnection, 'source'> | null | undefined): boolean => connection?.source === 'ready_made';

export interface OwnGrant {
  /** The grant's id (a link App's server id, or a key App's id as GET .../key-apps gives it). */
  serverId: string;
  name: string;
  serverUrl: string | null;
}

interface SeenByBotServer {
  /** `direct` for a key App: its "did not answer" is Orbit's own, from its last call, and only holds for a while (KEY_NO_ANSWER_HOLDS_MS). */
  kind?: string | null;
  signInLostAt?: Date | null;
  noAnswerAt?: Date | null;
}

/** After this wait a new request may try the same key again. No request is replayed. */
export const KEY_NO_ANSWER_HOLDS_MS = 5 * 60_000;

const stillNoAnswer = (one: SeenByBotServer, now: number): boolean =>
  !!one.noAnswerAt && (one.kind !== 'direct' || now - one.noAnswerAt.getTime() < KEY_NO_ANSWER_HOLDS_MS);

/** Health only. An unhealthy grant still occupies its place in the route selection. */
export const ownCopyWorks = (connected: boolean, ...seen: (SeenByBotServer | null | undefined)[]): boolean => {
  const now = Date.now();
  return connected && seen.every((one) => !one || (!one.signInLostAt && !stillNoAnswer(one, now)));
};

/** All enabled own grants, including failed ones. */
export async function ownGrantsOf(botId: string): Promise<OwnGrant[]> {
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { ownerId: true, roomId: true, deletedAt: true } });
  if (!bot?.ownerId || bot.roomId !== null || bot.deletedAt !== null) return [];
  const rows = await prisma.botMcpServer.findMany({
    where: { botId, enabled: true, connection: { ownerId: bot.ownerId } },
    include: { connection: true },
    orderBy: { createdAt: 'asc' },
  });
  return rows.flatMap((row) =>
    row.connection && isOwnApp(row.connection) ? [{ serverId: row.id, name: row.connection.name || row.name, serverUrl: row.connection.serverUrl }] : [],
  );
}

/** Enabled connections added straight on a Brick also hold their place when they fail. */
export async function brickOwnRowsOf(botId: string): Promise<OwnGrant[]> {
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { ownerId: true, roomId: true, deletedAt: true } });
  if (!bot?.ownerId || bot.roomId !== null || bot.deletedAt !== null) return [];
  const rows = await prisma.botMcpServer.findMany({
    where: { botId, enabled: true, connectionId: null },
    select: { id: true, name: true, serverUrl: true, authType: true, authConfig: true, signInLostAt: true, noAnswerAt: true },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map((row) => ({ serverId: row.id, name: row.name, serverUrl: row.serverUrl }));
}

export function connectedState(connection: AppConnection): { connected: boolean; reconnectRequired: boolean } {
  // A ready-made app is connected only once the provider confirmed the sign-in (lib/app-adapter/confirm.ts), never from the tap
  if (connection.source === 'ready_made') return { connected: !!connection.providerConfirmedAt && !connection.signInLostAt, reconnectRequired: false };
  // A key app is connected while its key works: the call route marks it lost when the service stops accepting it, and a new key clears that
  if (connection.kind === 'direct') return { connected: !connection.signInLostAt, reconnectRequired: !!connection.signInLostAt };
  if (connection.authType !== 'oauth') return { connected: true, reconnectRequired: false };
  if (!connection.authConfig) return { connected: false, reconnectRequired: false };
  try {
    const config = parseOAuthConfig(decryptApiKey(connection.authConfig));
    if (!config?.accessToken) return { connected: false, reconnectRequired: false };
    const needsHuman = isReconnectRequired(config) || !!config.reconnectRequired || !!refreshBlockedReason(config);
    return { connected: !needsHuman && !connection.signInLostAt, reconnectRequired: needsHuman };
  } catch {
    return { connected: false, reconnectRequired: false };
  }
}

export function rowSignedIn(row: { authType: string; authConfig: string | null }): boolean {
  if (row.authType !== 'oauth') return true;
  if (!row.authConfig) return false;
  try {
    const config = parseOAuthConfig(decryptApiKey(row.authConfig));
    return !!config?.accessToken && !isReconnectRequired(config) && !config.reconnectRequired && !refreshBlockedReason(config);
  } catch {
    return false;
  }
}

/** The first own grant that is the same App as this one, or null. */
export function ownCopyOf(own: readonly OwnGrant[], other: OtherAppLike): OwnGrant | null {
  return own.find((grant) => sameApp(grant, other)) ?? null;
}

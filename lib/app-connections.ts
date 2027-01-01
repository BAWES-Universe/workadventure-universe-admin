import { clearAppCheckReferences } from '@/lib/brick-check-clear';
import { randomBytes } from 'crypto';
import { Prisma, type AppConnection, type BotMcpServer } from '@prisma/client';
import { z } from 'zod';
import { readOverrides } from '@/lib/app-adapter/settings';
import { confirmReadyMade } from '@/lib/app-adapter/confirm';
import { prisma } from '@/lib/db';
import { lendAccess } from '@/lib/ai-key-lend';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { endApprovalsForServers } from '@/lib/bot-actions';
import { lockBotForApps } from '@/lib/bot-limits';
import { ownsBrick } from '@/lib/brick';
import { addNotice } from '@/lib/notices';
import { botUniverseId, recordUse } from '@/lib/app-uses';
import { checkShare, type AskOwner } from '@/lib/map-share-check';
import { isAppLendable } from '@/lib/app-lendable';
import { getManagedConnection, managesConnection } from '@/lib/app-team-access';
import { findUserByIdentifier } from '@/lib/user-identifier';
import { createMcpServerSchema } from '@/lib/mcp/server-input';
import { isReconnectRequired, parseOAuthConfig, refreshBlockedReason } from '@/lib/mcp/oauth-token';
import { syncToolSignInNotices, finishConnectionNotices } from '@/lib/tool-signin';
import { revokeAtApp } from '@/lib/mcp/revoke';
import { holdRefreshLease } from '@/lib/mcp/oauth-refresh';
import { checkSharedUse, isAppShareable, type OwnerNote } from '@/lib/app-share';
import { GITHUB_ROW_KEY, GITHUB_SOURCE, revokeGitHub } from '@/lib/github/connection';
import { logoPath } from '@/lib/provider-apps/directory';
import { ensureAppActions } from '@/lib/app-actions/catalog';
import { appCallIsPaused } from '@/lib/capability-pause';
import { ownCopyOf, ownGrantsOf } from '@/lib/app-same';
import { isTapTool, mayTap } from '@/lib/app-actions/may-tap';
import { lenderAsk } from '@/lib/lend-ask';

/**
 * Apps a person connects once (game #2001, "Apps").
 *
 * A connection is the link of an app and the way into it (a sign-in, a key or a token, encrypted as a bot's own server's
 * is), made by ONE person. It is never lent, shared or used for anyone else here. A Brick of theirs uses it through a grant:
 * a `BotMcpServer` row for that Brick whose `connectionId` points at the connection. The row keeps what is the Brick's own,
 * its four headings with today's defaults, its tools and their confirmations, its switch, so everything that works per Brick
 * today works for a grant unchanged. What is the app's, the link, the way in and the sign-in lost fields, is only ever read
 * from the connection (`effectiveServer`), never copied onto the row.
 *
 * Rules held here and again by the database (the trigger of migration 20261112100000):
 *  - A grant is only from a person to their own Brick. A room bot, or a Brick of someone else, never holds one.
 *  - A new Brick has no grant. Nothing grants an app by default.
 *  - Taking a grant away, or disconnecting, deletes the rows at once, ends every approval the person gave for them, and the
 *    next use finds nothing (`checkAppUse`), also in a chat that is already open and a goal that is already running.
 *  - A use through a connection is only for the person who owns it (`checkAppUse`).
 */

/** What a grant row is read together with, so its app's link and way in come from the connection. */
export const WITH_CONNECTION = { connection: true } as const;

export type ServerRow = BotMcpServer & { connection?: AppConnection | null };

/**
 * The row as it is used: for a grant, the app's name, link, way in, headers and sign-in lost fields come from its
 * connection. A row without a connection is returned as it is. A grant read without its connection is a mistake in the
 * caller, so it throws instead of serving a row with no link or credential.
 */
export function effectiveServer<T extends ServerRow>(row: T): T {
  if (!row.connectionId) return row;
  const connection = row.connection;
  if (!connection) throw new Error('A grant has to be read together with its connection');
  return {
    ...row,
    // The whole connection rides along on the row for callers that read other fields of it: for a key app it carries no key
    connection: connection.kind === 'direct' ? { ...connection, keyCipher: null } : connection,
    name: connection.name,
    serverUrl: connection.serverUrl,
    // A key app (game #2044) is never an app link and its key is never handed on: a grant of one carries no way in at all
    authType: connection.kind === 'direct' ? 'none' : connection.authType,
    authConfig: connection.kind === 'direct' ? null : connection.authConfig,
    headers: connection.kind === 'direct' ? null : connection.headers,
    signInLostAt: connection.signInLostAt,
    signInLostStatus: connection.signInLostStatus,
    noAnswerAt: connection.noAnswerAt,
    reconnectedAt: connection.reconnectedAt,
    connectedById: connection.connectedById,
    signInGeneration: connection.signInGeneration,
    noticesPendingAt: connection.noticesPendingAt,
  };
}

/** Why an app cannot be used for a request. The bot server only ever learns `allowed`, never what the app holds. */
export type AppUseRefusal = 'gone' | 'off' | 'not_owner' | 'not_lent' | 'limit_reached' | 'incomplete' | 'not_shared' | 'busy' | 'already_asked' | 'paused';

/** The four headings a bot's settings are kept under, and what a lend may narrow bots to. */
export const HEADINGS = ['lookUp', 'make', 'change', 'deleteSend'] as const;
export type Heading = (typeof HEADINGS)[number];

export interface AppUseVerdict {
  allowed: boolean;
  /** Present only when not allowed. */
  reason?: AppUseRefusal;
  /** True when this is a person's connection (a grant); false for an app set up on a bot as before, which this does not decide. */
  viaConnection: boolean;
  /** Set when someone other than the owner uses an App shared on a map Brick: who an Ask card goes to (lib/map-share.ts). */
  askOwner?: AskOwner;
  /** True when the app was made through the ready-made adapter: its use is paid by the universe, not the person (the meter's payer). */
  readyMade?: boolean;
  /** Who pays for this use: a person's own app lent to a universe is the lender's; a universe's own app is counted for that universe. */
  paidBy?: { kind: 'person'; personId: string } | { kind: 'universe'; universeId: string };
  /** Set when this is someone else asking a Brick for a job its owner shared (game #2006): the names of the fields that may come back, null for the whole answer. */
  shared?: { returns: string[] | null };
  /** For `limit_reached` on a shared job: when today's uses are back. */
  resetsAt?: Date;
  /** For `already_asked` on a shared job: what the first try came to (running, done, unknown or refunded). The job is never run again. */
  earlier?: string;
  /** Set on the one ask that made the day's note for the owner (game #2006): what the bot server needs to say it in their own chat with the Brick. */
  ownerNote?: OwnerNote;
}

export const useCheckSchema = z
  .object({
    /** Who is asking, as the bot server authenticated them: their WorkAdventure uuid or their email. A guest has no account. */
    requesterKey: z.string().trim().min(1).max(400).optional(),
    /** The Brick is working for its owner on its own, such as a goal they set (game #2002): no one else is asking. */
    forOwner: z.boolean().optional(),
    /** Required for a lent or a universe's own app (a use without it is refused as `incomplete`): the bot server's id for this call, so "uses a day" counts a retry once. */
    callId: z.string().trim().min(1).max(200).optional(),
    /** Required for a lent app (a use without it is refused as `incomplete`): which heading the tool falls under, so what the lender allowed is held at every use. */
    heading: z.enum(HEADINGS).optional(),
    /** Someone else asking a Brick for a job its owner shared (game #2006): the tool by its name in the app, and the names (never the values) of the inputs the ask carries. Both are required, else the ask is refused as `incomplete`. */
    tool: z.string().trim().min(1).max(255).optional(),
    argumentNames: z.array(z.string().max(200)).max(100).optional(),
    /**
     * Only asks whether this person's tap may run something that pays or deletes for good here (lib/app-actions/may-tap.ts): nothing
     * is used or counted. The bot server asks before it shows such a card, and again when it is tapped.
     */
    tapCheck: z.literal(true).optional(),
    /**
     * Someone who may not tap asks for what pays or deletes on a lent App: whose card it goes to (lib/lend-ask.ts). Nothing is used
     * or counted. An App shared with a Brick answers as it always does, which already says whom to ask.
     */
    askLender: z.literal(true).optional(),
  })
  .strict();

/**
 * For the last moment before a call leaves for an App shared on a map Brick: may this person still use it, as the same kind of
 * asker (its owner, or someone else) as when the call was let in? Who may use it can have been narrowed since.
 */
export const stillAllowedUse = (botId: string, serverId: string, who: { requesterKey?: string; forOwner?: boolean }, others: boolean) => async (): Promise<boolean> => {
  const now = await checkAppUse(botId, serverId, { requesterKey: who.requesterKey, forOwner: who.forOwner });
  return !!now?.allowed && !!now.askOwner === others;
};

/**
 * May this app be used right now, for this request? Called by the bot server on EVERY use of an app, not once per chat, so a
 * grant that was taken away, an app that was disconnected, or a turned-off switch stops it at once, also in a chat that is
 * already open and in a goal that is already running.
 *
 * A per-bot row (no connection) is allowed as before: its own rules are not changed here. For a grant, all of these must hold:
 *  - a person's app used by their own Brick: the row exists and is on, the Brick is still its owner's, and the person asking is
 *    its owner (or the Brick works for its owner on its own). Anyone else, in a group chat or on the map, gets nothing from it.
 *  - a person's app lent to a universe, used by a bot there: the lend still exists (taking it back stops the bot at once), the
 *    heading is one the lender allowed, and the day's uses are not used up. Any visitor may ask the bot.
 *  - a universe's own app, used by a bot of that universe: the row is on. Any visitor may ask the bot.
 * The answer never says what is in it or whose it is.
 */
export async function checkAppUse(botId: string, serverId: string, input: z.infer<typeof useCheckSchema>, options: { listing?: boolean } = {}): Promise<AppUseVerdict | null> {
  const row = await prisma.botMcpServer.findFirst({
    where: { id: serverId, botId },
    include: { connection: true, bot: { select: { roomId: true, ownerId: true, deletedAt: true } } },
  });
  if (!row) return null;
  if (input.tapCheck) {
    const may = row.enabled && (await mayTap(botId, serverId, input.requesterKey));
    return { allowed: may, ...(may ? {} : { reason: row.enabled ? ('not_owner' as const) : ('off' as const) }), viaConnection: !!row.connectionId };
  }
  if (input.askLender) {
    const lent = await lenderAsk(botId, serverId, input.requesterKey);
    if (lent) return lent.ask ? { allowed: true, viaConnection: true, askOwner: lent.ask } : { allowed: false, reason: 'not_owner', viaConnection: true };
  }
  const notTheirTap = async (): Promise<boolean> => input.heading === 'deleteSend' && !!input.tool && (await isTapTool(serverId, input.tool)) && !(await mayTap(botId, serverId, input.requesterKey));
  if (!row.connectionId) {
    if (!row.enabled) return { allowed: false, reason: 'off', viaConnection: false };
    if (await notTheirTap()) return { allowed: false, reason: 'not_owner', viaConnection: false };
    return { allowed: true, viaConnection: false };
  }
  const refuse = (reason: AppUseRefusal): AppUseVerdict => ({ allowed: false, reason, viaConnection: true });
  const connection = row.connection;
  if (!connection) return refuse('gone');
  // A custom map App stays with the original bot. It is neither lent nor paid for by its
  // universe. A human sign-in is only for that authenticated person, even on a look-up, except for an App the migration
  // moved here: it was open to every visitor of the room before and still is (`openToVisitors`).
  if (connection.mapBotId) {
    if (connection.mapBotId !== botId || !row.bot.roomId || row.bot.deletedAt) return refuse('gone');
    if (!row.enabled) return refuse('off');
    if (connection.authType === 'oauth' && !connection.openToVisitors) {
      const asker = input.requesterKey ? await findUserByIdentifier(input.requesterKey) : null;
      if (!asker || asker.isGuest || asker.id !== connection.connectedById) return refuse('not_owner');
    }
    if (await notTheirTap()) return refuse('not_owner');
    return { allowed: true, viaConnection: true };
  }
  // A person's own App on a map Brick they chose to let use it (lib/map-share.ts): its audience decides, on every use
  if (row.audience) {
    if (!connection.ownerId) return refuse('gone');
    if (!row.enabled) return refuse('off');
    if (input.callId && connection.source === 'ready_made' && (await appCallIsPaused(botId, input.callId))) return refuse('paused');
    const shared = await checkShare(row, connection.ownerId, { ...input, listing: options.listing });
    if (!shared.allowed) return refuse(shared.reason);
    return {
      allowed: true,
      viaConnection: true,
      paidBy: { kind: 'person', personId: shared.ownerId },
      ...(connection.source === 'ready_made' || connection.source === 'github' ? { readyMade: true } : {}),
      ...(shared.askOwner ? { askOwner: shared.askOwner } : {}),
    };
  }
  // The team paused Apps: a use (it has a call id) is refused before anything is counted or sent. Listing what an App can do is not a use.
  if (input.callId && connection.source === 'ready_made' && (await appCallIsPaused(botId, input.callId))) return refuse('paused');

  // A room bot: through a lend of a person's app, or through its universe's own app
  if (row.bot.roomId !== null) {
    if (row.bot.deletedAt !== null) return refuse('gone');
    const universeId = await botUniverseId(botId);
    if (!universeId) return refuse('gone');
    // A use with no call id could not be counted, and one with no heading could not be held to what the lender allowed: both are
    // refused, never let through unchecked
    if (!input.callId) return refuse('incomplete');
    if (connection.universeId) {
      if (connection.universeId !== universeId) return refuse('gone');
      if (!row.enabled) return refuse('off');
      if (await notTheirTap()) return refuse('not_owner');
      const recorded = await recordUse({ connectionId: connection.id, universeId, botId, callId: input.callId, limit: null, serverId: row.id });
      if (recorded === 'gone') return refuse('gone');
      if (recorded === 'off') return refuse('off');
      return { allowed: true, viaConnection: true, paidBy: { kind: 'universe', universeId } };
    }
    const lend = await prisma.appLend.findUnique({ where: { connectionId_universeId: { connectionId: connection.id, universeId } } });
    if (!lend || !connection.ownerId) return refuse('gone');
    // The lender must still be allowed to lend here: someone who left the universe, or lost Manage bots, no longer has their app
    // serving it (and billed to them) just because the lend row is still there
    if (!lend.lentById || !(await lendAccess(lend.lentById, universeId))) return refuse('gone');
    if (!row.enabled) return refuse('off');
    if (!input.heading) return refuse('incomplete');
    const things = Array.isArray(lend.things) ? (lend.things as unknown[]) : null;
    if (things && !things.includes(input.heading)) return refuse('not_lent');
    if (await notTheirTap()) return refuse('not_owner');
    const outcome = await recordUse({ connectionId: connection.id, universeId, botId, callId: input.callId, limit: lend.usesPerDay, serverId: row.id, lend: true });
    // Taken back while this check was waiting: nothing is recorded, and nothing is let through
    if (outcome === 'gone') return refuse('gone');
    if (outcome === 'off') return refuse('off');
    if (outcome === 'limit_reached') {
      await tellLenderOfLimit(lend, connection.name);
      return refuse('limit_reached');
    }
    return { allowed: true, viaConnection: true, paidBy: { kind: 'person', personId: lend.lentById ?? connection.ownerId } };
  }

  if (!connection.ownerId || !ownsBrick(row.bot, connection.ownerId)) return refuse('gone');
  if (!row.enabled) return refuse('off');
  // The person's own copy of this App works and is on for this Brick (lib/app-same.ts): it comes first, so the ready-made copy is as good as
  // off here and nothing is sent to it or paid for, whatever a bot server that does not read `ownCopyServerId` asks
  if (connection.source === 'ready_made' && ownCopyOf(await ownGrantsOf(botId, (own) => connectedState(own).connected), { key: connection.providerToolkit, name: connection.name })) return refuse('off');
  const allowed: AppUseVerdict = { allowed: true, viaConnection: true, ...(connection.source === 'ready_made' || connection.source === 'github' ? { readyMade: true } : {}) };
  if (input.forOwner === true) return allowed;
  const asker = input.requesterKey ? await findUserByIdentifier(input.requesterKey) : null;
  if (asker && !asker.isGuest && asker.id === connection.ownerId) return allowed;
  // Someone else (or nobody we can name): only a job the owner chose to share, and only inside what they picked (game #2006). A
  // grant with no share, and an app signed in as the person, stay "not the owner's use", exactly as before.
  if (!isAppShareable(connection)) return refuse('not_owner');
  // Paying or deleting for good only ever runs on the owner's tap, so never for someone else's job, picked or not
  if (input.tool && (await isTapTool(serverId, input.tool))) return refuse('not_shared');
  const botName = await prisma.bot.findUnique({ where: { id: botId }, select: { name: true } });
  const shared = await checkSharedUse({ id: row.id, botId, connectionId: connection.id }, connection.name, botName?.name ?? 'Your Brick', input);
  if (!shared) return refuse('not_owner');
  if (!shared.allowed) return { allowed: false, reason: shared.reason, viaConnection: true, ...(shared.resetsAt ? { resetsAt: shared.resetsAt } : {}), ...(shared.earlier ? { earlier: shared.earlier } : {}), ...(shared.ownerNote ? { ownerNote: shared.ownerNote } : {}) };
  return { allowed: true, viaConnection: true, shared: { returns: shared.returns }, paidBy: { kind: 'person', personId: shared.ownerId }, ...(shared.ownerNote ? { ownerNote: shared.ownerNote } : {}) };
}

/** The lender is told once a day that today's uses ran out, with what they need to change the limit. Never throws. */
async function tellLenderOfLimit(lend: { id: string; connectionId: string; universeId: string; lentById: string | null; usesPerDay: number | null }, appName: string): Promise<void> {
  if (!lend.lentById) return;
  try {
    const universe = await prisma.universe.findUnique({ where: { id: lend.universeId }, select: { name: true } });
    const day = new Date().toISOString().slice(0, 10);
    await addNotice({
      userId: lend.lentById,
      kind: 'app-lend-limit',
      dedupeKey: `app-lend-limit:${lend.id}:${day}`,
      title: `${appName} used up today's ${lend.usesPerDay ?? ''} uses in ${universe?.name ?? 'a universe'}`.replace('  ', ' '),
      body: `Bricks there carry on without ${appName} until tomorrow. You can change the limit.`,
      data: { connectionId: lend.connectionId, universeId: lend.universeId },
    });
  } catch (error) {
    console.error('[AppLend] Could not tell the lender about the limit:', error instanceof Error ? error.message : 'unknown');
  }
}

/* -------------------------------- connections -------------------------------- */

export class AppConnectionError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const NOT_FOUND = 'App not found';

/** One of the person's own connections, or null: someone else's looks exactly like one that does not exist. */
export async function getOwnedConnection(connectionId: string, ownerId: string): Promise<AppConnection | null> {
  return prisma.appConnection.findFirst({ where: { id: connectionId, ownerId } });
}

export const addConnectionSchema = createMcpServerSchema
  .safeExtend({ source: z.enum(['link', 'listed']).default('link') })
  .omit({ enabled: true });

/**
 * Adding an app by its link (POST /api/me/apps): the same input as any link, and an optional `requestKey` the game makes once per
 * attempt. The same key from the same person is the same request, so a repeat (the sheet retries after its wait) answers the
 * first app and never makes a second. Left out, every request makes an app, as before.
 */
export const addLinkSchema = addConnectionSchema.safeExtend({ requestKey: z.string().trim().min(1, 'requestKey must not be empty').max(200, 'requestKey must be at most 200 characters').nullish() });

/** A connection made from a person's own input is "link"; the list (lib/app-catalog.ts) adds `catalogKey` for its own. */
type NewConnection = Omit<z.infer<typeof addConnectionSchema>, 'source'> & { source: 'link' | 'listed' | 'ready_made' | 'github'; catalogKey?: string | null; requestKey?: string | null; providerToolkit?: string | null; providerAccountId?: string | null; connectKind?: 'none' | 'signIn' | 'key' | 'setup' | null };

/** The person connects an app. The way in is stored encrypted and never read back by a screen. */
export async function createConnection(ownerId: string, input: NewConnection, db: Prisma.TransactionClient | typeof prisma = prisma): Promise<AppConnection> {
  return db.appConnection.create({
    data: {
      ownerId,
      connectedById: ownerId,
      name: input.name,
      serverUrl: input.serverUrl,
      authType: input.authType,
      authConfig: input.authConfig ? encryptApiKey(input.authConfig) : null,
      headers: input.headers ?? undefined,
      source: input.source,
      catalogKey: input.catalogKey ?? null,
      requestKey: input.requestKey ?? null,
      providerToolkit: input.providerToolkit ?? null,
      providerAccountId: input.providerAccountId ?? null,
      connectKind: input.connectKind ?? null,
    },
  });
}

/**
 * The person adds an app by its link. With a `requestKey`, a repeat of the same request answers the app it first made (`created`
 * false) instead of making another: also two at once, since the database allows one app per person and key and the one that loses
 * answers the winner's. A key that comes back with a different app (another link, name or sign-in kind) is refused, never
 * answered with the first app, so a person who changed the link is not told it was added. Without a key, it always makes one.
 */
/**
 * The App a request with this key already made, or null when none did. A key that made a different App is refused (409). Read before
 * anything else is done for a repeat (a retry after the answer was lost answers the App it made, and does not try the link again).
 */
export async function madeByRequestKey(ownerId: string, input: Pick<NewConnection, 'name' | 'serverUrl' | 'authType'>, requestKey: string): Promise<{ id: string; name: string; created: false } | null> {
  const first = await prisma.appConnection.findFirst({ where: { ownerId, requestKey }, select: { id: true, name: true, serverUrl: true, authType: true } });
  if (!first) return null;
  if (first.name !== input.name || first.serverUrl !== input.serverUrl || first.authType !== input.authType) {
    throw new AppConnectionError(409, 'That requestKey was already used for a different app. Send a new requestKey for a new request.');
  }
  return { id: first.id, name: first.name, created: false };
}

export async function connectByLink(ownerId: string, input: Omit<NewConnection, 'source' | 'requestKey'>, requestKey?: string | null): Promise<{ id: string; name: string; created: boolean }> {
  if (!requestKey) {
    const made = await createConnection(ownerId, { ...input, source: 'link' });
    return { id: made.id, name: made.name, created: true };
  }
  const repeat = () => madeByRequestKey(ownerId, input, requestKey);
  const earlier = await repeat();
  if (earlier) return earlier;
  try {
    const made = await createConnection(ownerId, { ...input, source: 'link', requestKey });
    return { id: made.id, name: made.name, created: true };
  } catch (error) {
    // Two requests with one key at once: the database let one in, the other answers it
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const winner = await repeat();
      if (winner) return winner;
    }
    throw error;
  }
}

/** What a screen may know about a connection: never the way in itself, only whether it still works. */
export interface ConnectionView {
  id: string;
  name: string;
  serverUrl: string;
  authType: string;
  /** "Added by you" for an app the person pasted a link for. */
  source: string;
  /** An OAuth app that has signed in (and has not lost it). Keys, tokens and no sign-in are connected as soon as they exist. */
  connected: boolean;
  /** The sign-in expired or was lost: who can fix it is the owner, here, and one Reconnect fixes every Brick. */
  signInLostAt: Date | null;
  reconnectRequired: boolean;
  connectedAt: Date;
  /** `mcp`: an app link. `direct`: an app that runs from a service definition and the person's key (game #2044). */
  kind: string;
  /** A key app only: the last characters of its key, the only part of it that is ever shown. */
  keyLast4: string | null;
  /** A key app only: test or live, when the service's keys say. */
  keyMode: string | null;
  /** Whether it can be lent to a universe: an app added with a link and a key, a token or nothing. One signed in as the person never is. */
  lendable: boolean;
  /** Whether other people can be let ask a Brick for one of its jobs (game #2006): the same apps. One signed in as the person says "Only for you". */
  shareable: boolean;
  /** A super admin turned this App off in Universe for now: it is kept, and the game says so. Only ever true for an App from the list. */
  switchedOff: boolean;
  /**
   * Orbit's own address of the App's logo, or null when the list has none. Sent with the person's App so its picture never depends on which
   * part of the list the game has read. An App added by its link has none: a name typed by a person never earns a company's logo.
   */
  logo: string | null;
  /** The Bricks of this person that use it, each with what it may do (the four headings) and whether other people can ask it for a job of this app. */
  bricks: { botId: string; botName: string; serverId: string; enabled: boolean; headings: Headings; shared: boolean }[];
}

export interface Headings {
  lookUp: string;
  make: string;
  change: string;
  deleteSend: string;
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

type ConnectionWithGrants = AppConnection & { grants: (BotMcpServer & { bot: { id: string; name: string; deletedAt: Date | null; roomId: string | null }; share: { id: string } | null })[] };

/**
 * The key of the listed App a connection was made from: the ready-made one, else Universe's own GitHub App's, else the list entry's. None for an
 * App added by its link.
 */
const listKeyOf = (connection: AppConnection): string | null => connection.providerToolkit ?? (connection.source === GITHUB_SOURCE ? GITHUB_ROW_KEY : connection.catalogKey);

/** Of these connections' listed Apps, the keys the list has a logo for (one read for all of them). */
async function keysWithLogo(connections: readonly AppConnection[]): Promise<Set<string>> {
  const keys = [...new Set(connections.map(listKeyOf).filter((key): key is string => !!key))];
  if (keys.length === 0) return new Set();
  const rows = await prisma.providerApp.findMany({ where: { key: { in: keys }, logoUrl: { not: null } }, select: { key: true } });
  return new Set(rows.map((row) => row.key));
}

function toView(connection: ConnectionWithGrants, off: ReadonlySet<string>, logos: ReadonlySet<string>): ConnectionView {
  const listKey = listKeyOf(connection);
  const state = connectedState(connection);
  return {
    id: connection.id,
    name: connection.name,
    serverUrl: connection.serverUrl,
    authType: connection.authType,
    source: connection.source,
    kind: connection.kind,
    keyLast4: connection.kind === 'direct' ? connection.keyLast4 : null,
    keyMode: connection.kind === 'direct' ? connection.keyMode : null,
    connected: state.connected,
    signInLostAt: connection.signInLostAt,
    reconnectRequired: state.reconnectRequired || !!connection.signInLostAt,
    connectedAt: connection.createdAt,
    lendable: isAppLendable(connection),
    shareable: isAppShareable(connection),
    switchedOff: !!connection.providerToolkit && off.has(connection.providerToolkit),
    logo: listKey && logos.has(listKey) ? logoPath(listKey) : null,
    bricks: connection.grants
      // A Brick that waits deleted for Undo uses nothing and is not listed; a room bot that uses it through a lend is listed under "Lent to"
      .filter((grant) => grant.bot.deletedAt === null && grant.bot.roomId === null)
      .map((grant) => ({
        botId: grant.botId,
        botName: grant.bot.name,
        serverId: grant.id,
        enabled: grant.enabled,
        headings: { lookUp: grant.lookUpSetting, make: grant.makeSetting, change: grant.changeSetting, deleteSend: grant.deleteSendSetting },
        shared: !!grant.share,
      })),
  };
}

/** A ready-made app whose sign-in is not confirmed yet is asked about once more before it is shown, so a finished sign-in reads connected. */
export async function confirmIfPending<T extends AppConnection>(row: T): Promise<T> {
  if (row.source !== 'ready_made' || row.providerConfirmedAt) return row;
  const confirmedAt = await confirmReadyMade(row);
  return confirmedAt ? { ...row, providerConfirmedAt: confirmedAt } : row;
}

const GRANTS = { grants: { include: { bot: { select: { id: true, name: true, deletedAt: true, roomId: true } }, share: { select: { id: true } } }, orderBy: { createdAt: 'asc' as const } } };

/** Every app the person connected, oldest first, with the Bricks of theirs that use each. Only theirs. */
export async function listConnections(ownerId: string): Promise<ConnectionView[]> {
  const rows = await prisma.appConnection.findMany({ where: { ownerId }, include: GRANTS, orderBy: { createdAt: 'asc' } });
  const off = await appsSwitchedOff();
  const confirmed = await Promise.all(rows.map(confirmIfPending));
  const logos = await keysWithLogo(confirmed);
  return confirmed.map((row) => toView(row, off, logos));
}

/** The keys of the Apps a super admin turned off (one small setting, kept in memory for a few seconds). */
async function appsSwitchedOff(): Promise<Set<string>> {
  return new Set([...(await readOverrides())].filter(([, override]) => override.enabled === false).map(([key]) => key));
}

export async function readConnection(connectionId: string, ownerId: string): Promise<ConnectionView | null> {
  const row = await prisma.appConnection.findFirst({ where: { id: connectionId, ownerId }, include: GRANTS });
  if (!row) return null;
  const confirmed = await confirmIfPending(row);
  return toView(confirmed, await appsSwitchedOff(), await keysWithLogo([confirmed]));
}

/** The Bricks the person has, so the app's page can offer "Let it use Gmail" for each one that does not use it yet. */
export async function ownBricks(ownerId: string): Promise<{ id: string; name: string }[]> {
  return prisma.bot.findMany({ where: { ownerId, roomId: null, deletedAt: null }, select: { id: true, name: true }, orderBy: { createdAt: 'asc' } });
}

/* ----------------------------------- grants ----------------------------------- */

/**
 * "Let it use Gmail": one of the person's own Bricks may use one of their own connections. Asked twice, the second answer is
 * the same grant. Null when either is not theirs: a Brick of someone else, a room bot, a Brick waiting deleted, a connection
 * that is not theirs. The row starts with today's defaults for the four headings, so a change or a send still asks first.
 */
export async function grantToBrick(ownerId: string, connectionId: string, botId: string): Promise<BotMcpServer | null> {
  const connection = await getOwnedConnection(connectionId, ownerId);
  if (!connection) return null;
  // A key app's grant carries no way in at all (effectiveServer): this is also how a Brick taken off it gets it back
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { roomId: true, ownerId: true, deletedAt: true } });
  if (!bot || !ownsBrick(bot, ownerId)) return null;
  let grant: BotMcpServer | null;
  try {
    grant = await prisma.$transaction(async (tx) => {
      // The Brick's row is held and its owner asked again: one handed over a moment ago gets nothing of the old owner's
      await lockBotForApps(tx, botId);
      const held = await tx.bot.findFirst({ where: { id: botId, ownerId }, select: { sharedAt: true } });
      if (!held) return null;
      return tx.botMcpServer.create({
        // The link is the connection's and is never copied: the column is not null, so it stays empty here and is read through effectiveServer
        data: {
          botId,
          connectionId,
          name: connection.name,
          serverUrl: '',
          authType: 'none',
          connectedById: ownerId,
          // GitHub works as its owner says in chat (merging included), with no question cards of its own (game #2041)
          // On a Brick someone else has been in, it starts on the ordinary ask-first defaults, which the owner may change
          ...(connection.source === 'github' && !held.sharedAt ? { changeSetting: 'rightAway', deleteSendSetting: 'rightAway' } : {}),
        },
      });
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return prisma.botMcpServer.findFirst({ where: { botId, connectionId } });
    }
    throw error;
  }
  if (!grant) return null;
  // A ready-made App's list of actions is read now (in the background, never a reason the grant fails), so the grant's first read as
  // actions (the bot server's or the Brick's screen, `?actions=1`) finds it there
  if (connection.source === 'ready_made' && connection.providerToolkit) void ensureAppActions(connection.providerToolkit);
  return grant;
}

/**
 * "Remove": the Brick stops using it. Its row is deleted, every approval the person gave for it ends and every card that waits
 * is closed, in the same step, so nothing already said yes to can still run through it. True when there was a grant.
 */
export async function removeGrant(ownerId: string, connectionId: string, botId: string): Promise<boolean> {
  const connection = await getManagedConnection(connectionId, ownerId);
  if (!connection) return false;
  const removed = await prisma.$transaction(async (tx) => {
    // The Brick, then the grant, then its cards (see removeShare, lib/map-share.ts)
    await lockBotForApps(tx, botId);
    await tx.$queryRaw`SELECT 1 AS one FROM "bot_mcp_servers" WHERE "bot_id" = ${botId} AND "connection_id" = ${connectionId} FOR UPDATE`;
    const row = await tx.botMcpServer.findFirst({ where: { botId, connectionId }, select: { id: true } });
    if (!row) return false;
    await clearAppCheckReferences(tx, [{ id: row.id, botId }]);
    await endApprovalsForServers(tx, [row.id]);
    await tx.botMcpServer.delete({ where: { id: row.id } });
    return true;
  });
  if (removed) await syncToolSignInNotices(botId);
  return removed;
}

/**
 * "Disconnect": the app is taken away from every Brick at once. The connection and every grant of it are deleted, and every
 * approval for them ends. Nothing in the person's account at the app is touched. False when it is not theirs.
 */
export async function disconnect(ownerId: string, connectionId: string): Promise<boolean> {
  if (!(await getManagedConnection(connectionId, ownerId))) return false;
  // A renewal of the sign-in may be in flight: wait for it, then read the sign-in as it is now, so the app is asked to take back the
  // newest token and not one the renewal has just replaced
  const letGo = await holdRefreshLease(connectionId);
  let connection: AppConnection | null;
  let bots: string[];
  try {
    connection = await getManagedConnection(connectionId, ownerId);
    if (!connection) return false;
    bots = await prisma.$transaction(async (tx) => {
      // A concurrent grant must finish before we list the references to erase, or wait until its App is gone.
      await tx.$queryRaw`SELECT id FROM app_connections WHERE id = ${connectionId} FOR UPDATE`;
      const rows = await tx.botMcpServer.findMany({ where: { connectionId }, select: { id: true, botId: true } });
      await clearAppCheckReferences(tx, rows);
      await endApprovalsForServers(tx, rows.map((row) => row.id));
      // The rows go with it (onDelete cascade); the connection is gone in the same statement as the rows are
      await tx.appConnection.delete({ where: { id: connectionId } });
      return [...new Set(rows.map((row) => row.botId))];
    });
  } finally {
    await letGo();
  }
  // The sign-in cards that were about it go too; a failed report never undoes the disconnect
  for (const botId of bots) await syncToolSignInNotices(botId);
  // Best effort, after everything above: the app takes the sign-in back when it said where (never throws)
  if (connection.source === 'github') await revokeGitHub(connection);
  else await revokeAtApp(connection);
  return true;
}

/** Renames the app on the person's own pages. The link and the way in are changed only by connecting it again. */
export async function renameConnection(ownerId: string, connectionId: string, name: string): Promise<boolean> {
  const connection = await getManagedConnection(connectionId, ownerId);
  if (!connection) return false;
  const done = await prisma.appConnection.updateMany({ where: { id: connectionId }, data: { name } });
  return done.count === 1;
}

/* --------------------------------- signing in --------------------------------- */

/**
 * The one ticket a sign-in page may bring back. A new sign-in replaces the last one, so the return of an older sign-in that
 * was opened twice, or of one that was already used, finds a ticket that no longer matches and is refused (check 38).
 */
export async function newSignInNonce(connectionId: string): Promise<string> {
  const nonce = randomBytes(24).toString('base64url');
  await prisma.appConnection.update({ where: { id: connectionId }, data: { signInNonce: nonce } });
  return nonce;
}

/**
 * A sign-in begins: the generation moves up and the new number goes into its state. Whichever sign-in began last is the only one whose
 * tokens may be stored, so a slow older sign-in that finishes after a newer one never writes over it.
 */
export async function newSignInGeneration(target: { connectionId: string } | { serverId: string }): Promise<number> {
  const data = { signInGeneration: { increment: 1 } };
  const select = { signInGeneration: true } as const;
  const row = 'connectionId' in target
    ? await prisma.appConnection.update({ where: { id: target.connectionId }, data, select })
    : await prisma.botMcpServer.update({ where: { id: target.serverId }, data, select });
  return row.signInGeneration;
}

/**
 * A sign-in of an app begins: the ticket and the generation are set by ONE write, and both come back from it. Made apart, two sign-ins begun at the same
 * moment could leave the ticket of one with the number of the other, a pair nobody holds, and neither could finish.
 */
export async function beginConnectionSignIn(connectionId: string): Promise<{ nonce: string; generation: number }> {
  const nonce = randomBytes(24).toString('base64url');
  const row = await prisma.appConnection.update({ where: { id: connectionId }, data: { signInNonce: nonce, signInGeneration: { increment: 1 } }, select: { signInGeneration: true } });
  return { nonce, generation: row.signInGeneration };
}

/** Uses the ticket exactly once: true for the first return that carries the current one, false for anything else. */
export async function takeSignInNonce(connectionId: string, nonce: string | undefined): Promise<boolean> {
  if (!nonce) return false;
  const taken = await prisma.appConnection.updateMany({ where: { id: connectionId, signInNonce: nonce }, data: { signInNonce: null } });
  return taken.count === 1;
}

/**
 * The person signed the app in again (a new sign-in): what was down is cleared at once for every Brick that uses it, the time is
 * kept so a failure a call saw before it and reports after it never starts an outage, and the cards that were about it go.
 * Never throws: the sign-in has already gone through.
 */
export async function markConnectionReconnected(connectionId: string, personId: string | null): Promise<void> {
  try {
    const connection = await prisma.appConnection.findUnique({
      where: { id: connectionId },
      select: { signInLostAt: true, noAnswerAt: true, ownerId: true, universeId: true, grants: { select: { botId: true } } },
    });
    if (!connection) return;
    const wasDown = !!connection.signInLostAt || !!connection.noAnswerAt;
    await prisma.appConnection.update({
      where: { id: connectionId },
      data: wasDown ? { signInLostAt: null, signInLostStatus: null, noAnswerAt: null, reconnectedAt: new Date(), ...(connection.signInLostAt ? { noticesPendingAt: new Date() } : {}) } : { reconnectedAt: new Date() },
    });
    // Only the owner (or a manager of a universe's own app) can have signed it in; remembering who can fail (that account may be gone)
    // and never undoes the clear. A team app signed in again names the one who did it, so it no longer depends on whoever left.
    if (personId && (await managesConnection(personId, { id: connectionId, ownerId: connection.ownerId, universeId: connection.universeId }))) {
      await prisma.appConnection.update({ where: { id: connectionId }, data: { connectedById: personId } }).catch(() => undefined);
    }
    // The cards of every Brick that uses it; one that could not be finished now is finished by the next report for this connection
    if (connection.signInLostAt) await finishConnectionNotices(connectionId);
  } catch (error) {
    console.error('[AppConnection] Could not clear the lost sign-in:', error instanceof Error ? error.message : 'unknown');
  }
}

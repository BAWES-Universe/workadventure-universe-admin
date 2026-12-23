import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { appCallIsPaused } from '@/lib/capability-pause';
import { getInstantFunds, type Hold } from '@/lib/instant/funds';
import type { LinkAnswer } from '@/lib/app-adapter/types';
import { McpCallError, withAppServer, type AppServer, type ServerAuth } from '@/lib/added-apps/mcp';
import { dollars, offeredName, pricedDescription, pricedTitle, readActions, type AddedAction } from '@/lib/added-apps/values';

/**
 * An App Universe pays for, answered by Orbit as an app link: the bot server sends it the messages it sends any App
 * (POST /api/ready-made/link), and Orbit runs the action at the App's address with Universe's key, which never leaves Orbit.
 *
 * Money: a paid use holds its price from the person's Instant Apps credit before anything is sent, is charged only when the App answered
 * that it worked, and is given back otherwise. A call id runs once. A rule the person said in chat is checked inside the hold.
 */

export type AddedLinkOutcome = { status: 'done'; answer: LinkAnswer } | { status: 'gone' | 'not_owner' | 'already_asked' | 'refused' | 'paused' };

const METHODS = new Set(['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);

/** How long a call may run at the App when the bot server says nothing: inside its own wait of a minute, so a charge never outlives it. */
const DEFAULT_CALL_MS = 55_000;
const MAX_CALL_MS = 10 * 60_000;
/** The answer has to get back to the bot server inside its wait. */
const RETURN_MARGIN_MS = 5_000;
/** A use still open after the longest call has ended was cut off (a restart, a crash): it is finished by the sweep. */
const STALE_AFTER_MS = MAX_CALL_MS + 5 * 60_000;

const rpc = (id: unknown, result: unknown, status = 200): LinkAnswer => ({
  status,
  contentType: 'application/json',
  sessionId: null,
  body: JSON.stringify({ jsonrpc: '2.0', id: id ?? null, result }),
});

const said = (id: unknown, text: string): AddedLinkOutcome => ({ status: 'done', answer: rpc(id, { content: [{ type: 'text', text }], isError: true }) });

const holdKeyOf = (useId: string) => `added:${useId}`;

/** Why the price could not be held, in words the Brick passes on. Nothing was sent to the App. */
function refusalWords(held: Extract<Hold, { ok: false }>, price: number, app: string): string {
  if (held.reason === 'rule') return held.words;
  const cost = `${app} costs ${dollars(price)} a use`;
  if (held.reason === 'credit_used_up') return `${cost} and their Instant Apps credit doesn't cover it, so nothing was done. Tell them in one short line: they can ask for more on their Usage page, or use another App with their own account.`;
  if (held.reason === 'credit_not_given') return `${cost}, and they have no Instant Apps credit this month, so nothing was done. Tell them in one short line: they can use another App with their own account.`;
  return `${app} can't be paid for right now, so nothing was done and nothing was charged. It can be tried again later.`;
}

/** Charges a use that worked. When the books don't take it, it stays `worked` and the sweep asks again. */
async function charge(use: { id: string; priceMicros: number }): Promise<void> {
  const settled = await getInstantFunds().settle({ key: holdKeyOf(use.id), chargeMicros: use.priceMicros });
  if (settled.ok) await prisma.addedAppUse.update({ where: { id: use.id }, data: { state: 'charged' } });
}

/** Gives back a use that did not happen or did not work. When the books don't answer, it stays held and the sweep asks again. */
async function giveBack(useId: string): Promise<void> {
  const released = await getInstantFunds().release({ key: holdKeyOf(useId) });
  if (released.ok || released.none) await prisma.addedAppUse.update({ where: { id: useId }, data: { state: 'released' } });
}

/** Finishes uses that were cut off before they were charged or given back. Safe to run any number of times. */
export async function sweepAddedUses(now: Date = new Date(), take = 50): Promise<{ charged: number; released: number }> {
  const open = await prisma.addedAppUse.findMany({
    // `worked` only waits for the books; the others may still be running until the longest call has ended
    where: { OR: [{ state: 'worked' }, { state: { in: ['holding', 'held'] }, updatedAt: { lt: new Date(now.getTime() - STALE_AFTER_MS) } }] },
    orderBy: { updatedAt: 'asc' },
    take,
    select: { id: true, state: true, priceMicros: true },
  });
  let charged = 0;
  let released = 0;
  for (const use of open) {
    if (use.priceMicros === 0) continue;
    if (use.state === 'worked') {
      await charge(use);
      charged++;
    } else {
      await giveBack(use.id);
      released++;
    }
  }
  return { charged, released };
}

/** What a person's connection reaches: the entry as it is now. Null when the App was removed. */
async function addedEntry(catalogKey: string | null) {
  if (!catalogKey) return null;
  const entry = await prisma.appCatalogEntry.findFirst({ where: { key: catalogKey, access: 'universe' } });
  if (!entry) return null;
  const server: AppServer = { url: entry.serverUrl, authType: entry.authType as ServerAuth, key: entry.universeKey ? decryptApiKey(entry.universeKey) : null };
  return { entry, server, actions: readActions(entry.actions) };
}

/** The actions as the App's list shows them: only the ones that have a price, each saying it and named after its App. */
export const listedActions = (key: string, actions: AddedAction[]) =>
  actions.map((action) => ({
    name: offeredName(key, action.name),
    title: pricedTitle(action),
    ...(pricedDescription(action) ? { description: pricedDescription(action) } : {}),
    inputSchema: action.inputSchema,
    ...(action.annotations ? { annotations: { ...action.annotations, title: pricedTitle(action) } } : {}),
  }));

export interface AddedLinkInput {
  botId: string;
  connectionId: string;
  ownerId: string;
  message: Record<string, unknown>;
  callId: string | null;
  /** How long the bot server will wait for this answer. */
  waitMs?: number;
  signal?: AbortSignal;
}

export async function linkAddedApp(input: AddedLinkInput): Promise<AddedLinkOutcome> {
  const method = typeof input.message.method === 'string' ? input.message.method : '';
  if (!METHODS.has(method)) return { status: 'refused' };
  const connection = await prisma.appConnection.findFirst({ where: { id: input.connectionId, ownerId: input.ownerId, source: 'universe' }, select: { catalogKey: true } });
  if (!connection) return { status: 'gone' };
  const bot = await prisma.bot.findUnique({ where: { id: input.botId }, select: { roomId: true, ownerId: true } });
  if (!bot || bot.roomId !== null || bot.ownerId !== input.ownerId) return { status: 'not_owner' };
  const found = await addedEntry(connection.catalogKey);
  if (!found) return { status: 'gone' };

  const id = input.message.id;
  if (method === 'initialize') {
    const params = (input.message.params ?? {}) as { protocolVersion?: unknown };
    return {
      status: 'done',
      answer: rpc(id, {
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: found.entry.key, title: found.entry.name, version: '1.0.0' },
      }),
    };
  }
  if (method === 'notifications/initialized') return { status: 'done', answer: { status: 202, contentType: null, sessionId: null, body: '' } };
  if (method === 'tools/list') return { status: 'done', answer: rpc(id, { tools: listedActions(found.entry.key, found.actions) }) };
  return callAction(input, found, id);
}

async function callAction(input: AddedLinkInput, found: NonNullable<Awaited<ReturnType<typeof addedEntry>>>, id: unknown): Promise<AddedLinkOutcome> {
  const params = (input.message.params ?? {}) as { name?: unknown; arguments?: unknown };
  const app = found.entry.name;
  const action = found.actions.find((one) => offeredName(found.entry.key, one.name) === params.name);
  if (!action) return said(id, `${app} no longer offers this, so nothing was done.`);
  if (!input.callId) return { status: 'refused' };
  if (await appCallIsPaused(input.botId, input.callId)) return { status: 'paused' };
  const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? (params.arguments as Record<string, unknown>) : {};
  const price = action.priceMicros;

  // Anything cut off earlier is finished first, so it never counts against this use
  await sweepAddedUses(new Date(), 5).catch((error) => console.error('[AddedApps] Could not finish earlier uses:', error instanceof Error ? error.message : 'unknown'));

  // The record comes first: a call id runs once, here or on any other Orbit server, and after a restart
  let use: { id: string; priceMicros: number };
  try {
    use = await prisma.addedAppUse.create({
      data: { entryKey: found.entry.key, personId: input.ownerId, botId: input.botId, callId: input.callId, tool: action.name, priceMicros: price, state: price > 0 ? 'holding' : 'free' },
      select: { id: true, priceMicros: true },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return { status: 'already_asked' };
    throw error;
  }

  if (price > 0) {
    const funds = getInstantFunds();
    const held = await funds.reserve({
      key: holdKeyOf(use.id),
      personId: input.ownerId,
      amountMicros: price,
      botId: input.botId,
      charge: { class: 'instant', route: 'added_app', provider: found.entry.key, priceVersion: String(price) },
    });
    if (!held.ok) {
      // Nothing was sent. A hold that may have landed is closed, and the call may be asked again
      if (held.reason === 'unavailable') await funds.release({ key: holdKeyOf(use.id) });
      await prisma.addedAppUse.delete({ where: { id: use.id } });
      return said(id, refusalWords(held, price, app));
    }
    await prisma.addedAppUse.update({ where: { id: use.id }, data: { state: 'held' } });
  }

  const timeoutMs = Math.min(MAX_CALL_MS, Math.max(1_000, input.waitMs ? input.waitMs - RETURN_MARGIN_MS : DEFAULT_CALL_MS));
  let result: Record<string, unknown> | null = null;
  try {
    result = await withAppServer(found.server, { timeoutMs, signal: input.signal }, (session) => session.request('tools/call', { name: action.name, arguments: args }));
  } catch (error) {
    if (!(error instanceof McpCallError)) console.error('[AddedApps] A call could not be made:', error instanceof Error ? error.name : 'unknown');
  }

  // Given up on while it ran: the bot server never gets the answer, so nothing is charged
  if (input.signal?.aborted) result = null;
  const worked = !!result && result.isError !== true;
  if (price > 0) {
    if (worked) {
      await prisma.addedAppUse.update({ where: { id: use.id }, data: { state: 'worked' } });
      await charge(use);
    } else {
      await giveBack(use.id);
    }
  }
  const nothing = price > 0 ? ' Nothing was charged.' : '';
  if (!result) return said(id, `${app} didn’t answer.${nothing}`);
  if (!worked && price > 0) {
    const content = Array.isArray(result.content) ? result.content : [];
    return { status: 'done', answer: rpc(id, { ...result, content: [...content, { type: 'text', text: nothing.trim() }] }) };
  }
  return { status: 'done', answer: rpc(id, result) };
}

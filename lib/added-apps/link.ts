import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { appCallIsPaused } from '@/lib/capability-pause';
import { getInstantFunds, type Hold } from '@/lib/instant/funds';
import { getInstantPause } from '@/lib/instant/state';
import { recordMeterEvent } from '@/lib/meter';
import { personKeyOf } from '@/lib/meter-values';
import { closeReceipt, openReceipt, settleReceipt } from '@/lib/task-receipts';
import type { LinkAnswer } from '@/lib/app-adapter/types';
import { McpCallError, withAppServer, type AppServer, type ServerAuth } from '@/lib/added-apps/mcp';
import { dollars, offeredName, pricedDescription, pricedTitle, readActions, type AddedAction } from '@/lib/added-apps/values';

/**
 * An App Universe pays for, answered by Orbit as an app link: the bot server sends it the messages it sends any App
 * (POST /api/ready-made/link), and Orbit runs the action at the App's address with Universe's key, which never leaves Orbit.
 *
 * Money: a paid use holds its price from the person's Instant Apps credit before anything is sent, is charged only when the App answered
 * that it worked AND the bot server said it has that answer (RECEIVED_METHOD), and is given back otherwise, also when that word never
 * comes: a stopped task or a lost reply costs the person nothing. A call id runs once. A rule the person said in chat is checked inside the hold.
 * Never more than was shown: a paid call carries the price its card showed, and a higher price now sends and holds nothing.
 */

export type AddedLinkOutcome = { status: 'done'; answer: LinkAnswer } | { status: 'gone' | 'not_owner' | 'already_asked' | 'refused' | 'paused' };

const METHODS = new Set(['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);

/** The bot server's word that it has a paid call's answer: only then is it charged. */
export const RECEIVED_METHOD = 'universe/received';

/** How long a call may run at the App when the bot server says nothing: inside its own wait of a minute, so a charge never outlives it. */
const DEFAULT_CALL_MS = 55_000;
const MAX_CALL_MS = 10 * 60_000;
/** The answer has to get back to the bot server inside its wait. */
const RETURN_MARGIN_MS = 5_000;
/** A use still open after the longest call has ended was cut off (a restart, a crash): it is finished by the sweep. */
const STALE_AFTER_MS = MAX_CALL_MS + 5 * 60_000;
/** A use nobody could finish for this long is reported, so someone looks. */
const REPORT_AFTER_MS = 24 * 60 * 60_000;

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
  // Some credit may be left, only not enough: asking for more is offered when it is all used up, so it is not promised here
  if (held.reason === 'credit_used_up') return `${cost} and their Instant Apps credit doesn't cover it, so nothing was done. Tell them in one short line: what they have left is on their Usage page, or they can use another App with their own account.`;
  if (held.reason === 'credit_not_given') return `${cost}, and they have no Instant Apps credit this month, so nothing was done. Tell them in one short line: they can use another App with their own account.`;
  return `${app} can't be paid for right now, so nothing was done and nothing was charged. It can be tried again later.`;
}

const useFields = { id: true, state: true, entryKey: true, personId: true, botId: true, tool: true, priceMicros: true, taskKey: true, createdAt: true } as const;
type Use = Prisma.AddedAppUseGetPayload<{ select: typeof useFields }>;

/** Writes a charged use where charges are read: the books of uses (the cost page) and the person's receipt. Safe to say again. */
async function writeDown(use: Use): Promise<void> {
  const entry = await prisma.appCatalogEntry.findFirst({ where: { key: use.entryKey, access: 'universe' }, select: { name: true, actions: true } });
  const app = entry?.name ?? use.entryKey;
  const action = readActions(entry?.actions).find((one) => one.name === use.tool);
  await recordMeterEvent({
    eventId: holdKeyOf(use.id),
    kind: 'app_use',
    pool: 'chat',
    occurredAt: use.createdAt,
    personKey: personKeyOf({ personId: use.personId }),
    personId: use.personId,
    botId: use.botId,
    brick: true,
    payerKind: 'universe',
    payerPersonId: null,
    route: 'added_app',
    jobId: null,
    quantity: 1,
    unit: 'use',
    // What the App bills Universe for a use is not something Universe is told
    costMicros: null,
    basis: 'unknown',
    sourceRef: `added_app_uses:${use.id}`,
    detail: { app, entryKey: use.entryKey, tool: use.tool, customerMicros: use.priceMicros, runId: use.id, taskKey: use.taskKey },
  });
  const task = { botId: use.botId, personId: use.personId, taskKey: use.taskKey };
  const opened = await openReceipt({ ...task, title: action?.title ?? app, category: 'apps', payer: { kind: 'person', personId: use.personId, name: null } });
  // A receipt made here ends here. One the task already had is its owner's to end, and one that had ended is put right
  if (opened.created) await closeReceipt({ ...task, state: 'done' });
  else await settleReceipt(task);
}

/** Charges a use that worked and writes it down. It stays `worked` until all of that is done, and the sweep says it again. */
async function charge(use: Use): Promise<boolean> {
  const settled = await getInstantFunds().settle({ key: holdKeyOf(use.id), chargeMicros: use.priceMicros });
  if (!settled.ok) return false;
  await writeDown(use);
  await prisma.addedAppUse.update({ where: { id: use.id }, data: { state: 'charged' } });
  return true;
}

/** Gives back a use that did not happen or did not work. When the books don't answer, it stays held and the sweep asks again. */
async function giveBack(use: Use): Promise<boolean> {
  const released = await getInstantFunds().release({ key: holdKeyOf(use.id) });
  if (!released.ok && !released.none) return false;
  // A dispatched failure is still a step of the task after its hold is returned. A refusal before dispatch is not.
  if (use.state === 'returning') await settleReceipt(use);
  await prisma.addedAppUse.update({ where: { id: use.id }, data: { state: use.state === 'returning' ? 'failed' : 'released' } });
  return true;
}

const whyNot = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

/** Finishes uses that were cut off before they were charged or given back. Safe to run any number of times. */
export async function sweepAddedUses(now: Date = new Date(), take = 50): Promise<{ charged: number; released: number }> {
  const open = await prisma.addedAppUse.findMany({
    // `worked` only waits for the books; the others may still be running, or waiting for the bot server's word, until the longest call has ended
    where: { OR: [{ state: { in: ['worked', 'returning'] } }, { state: { in: ['holding', 'held', 'answered'] }, updatedAt: { lt: new Date(now.getTime() - STALE_AFTER_MS) } }] },
    orderBy: { updatedAt: 'asc' },
    take,
    select: useFields,
  });
  let charged = 0;
  let released = 0;
  for (const use of open) {
    const worked = use.state === 'worked';
    // Taken out of `answered` first, so a late word from the bot server cannot charge what is being given back
    if (use.state === 'answered') {
      if ((await prisma.addedAppUse.updateMany({ where: { id: use.id, state: 'answered' }, data: { state: 'held' } })).count === 0) continue;
      use.state = 'held';
    }
    const done = await (worked ? charge(use) : giveBack(use)).catch((error) => {
      console.error('[AddedApps] Could not finish a use:', whyNot(error));
      return false;
    });
    if (done) {
      if (worked) charged++;
      else released++;
      continue;
    }
    // To the back of the line, so uses that cannot be finished never hold up the ones that can
    await prisma.addedAppUse.updateMany({ where: { id: use.id, state: use.state }, data: { updatedAt: new Date() } });
    if (now.getTime() - use.createdAt.getTime() > REPORT_AFTER_MS) {
      Sentry.captureMessage('An App use added in Orbit has not been finished for a day', { level: 'warning', tags: { area: 'added-apps', state: use.state }, extra: { useId: use.id } });
    }
  }
  return { charged, released };
}

/** The bot server has the answer of this call: a use that worked is charged now. Saying it again, or too late, changes nothing. */
export async function confirmAddedUse(botId: string, callId: string): Promise<void> {
  const use = await prisma.addedAppUse.findUnique({ where: { botId_callId: { botId, callId } }, select: useFields });
  if (!use) return;
  const { count } = await prisma.addedAppUse.updateMany({ where: { id: use.id, state: 'answered' }, data: { state: 'worked' } });
  if (count === 0) return;
  // What is left undone, the sweep finishes
  await charge({ ...use, state: 'worked' }).catch((error) => console.error('[AddedApps] A use is left for the sweep to finish:', whyNot(error)));
}

/** What a person's connection reaches: the entry as it is now. Null when the App was removed. */
async function addedEntry(catalogKey: string | null) {
  if (!catalogKey) return null;
  // Turned off, it takes no new use; what already ran is still finished by the sweep
  const entry = await prisma.appCatalogEntry.findFirst({ where: { key: catalogKey, access: 'universe', enabled: true } });
  if (!entry) return null;
  const server: AppServer = { url: entry.serverUrl, authType: entry.authType as ServerAuth, key: entry.universeKey ? decryptApiKey(entry.universeKey) : null };
  return { entry, server, actions: readActions(entry.actions) };
}

/** The actions as the App's list shows them: only the ones that have a price, each saying it and named after its App. */
export const listedActions = (key: string, actions: AddedAction[]) =>
  actions.map((action) => ({
    name: offeredName(key, action.name, action.nameVersion),
    title: pricedTitle(action),
    ...(pricedDescription(action) ? { description: pricedDescription(action) } : {}),
    inputSchema: action.inputSchema,
    // The bot server sends this back with the call: what the card showed
    _meta: { priceMicros: action.priceMicros },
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
  /** The price the call was shown or approved at, from the list the bot server read. */
  priceMicros?: number;
  /** The bot server's id for the task this call belongs to, so a rule about one task counts it with the rest. */
  taskKey?: string;
  signal?: AbortSignal;
}

export async function linkAddedApp(input: AddedLinkInput): Promise<AddedLinkOutcome> {
  const deadline = Date.now() + Math.min(MAX_CALL_MS, Math.max(1_000, input.waitMs ? input.waitMs - RETURN_MARGIN_MS : DEFAULT_CALL_MS));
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
  return callAction(input, found, id, deadline);
}

async function callAction(input: AddedLinkInput, found: NonNullable<Awaited<ReturnType<typeof addedEntry>>>, id: unknown, deadline: number): Promise<AddedLinkOutcome> {
  const params = (input.message.params ?? {}) as { name?: unknown; arguments?: unknown };
  const app = found.entry.name;
  const matches = found.actions.filter((one) => offeredName(found.entry.key, one.name, one.nameVersion) === params.name);
  const action = matches[0];
  if (matches.length !== 1) return said(id, `${app} no longer offers this, so nothing was done.`);
  if (!input.callId) return { status: 'refused' };
  // A call that already ran is said to be that, paused or not: "not done" would have it asked, and charged, again
  if (await prisma.addedAppUse.findUnique({ where: { botId_callId: { botId: input.botId, callId: input.callId } }, select: { id: true } })) return { status: 'already_asked' };
  const price = action.priceMicros;
  if (await appCallIsPaused(input.botId, input.callId)) return { status: 'paused' };
  // A paid action spends Instant Apps credit, so Instant's own pause stops it too
  if (price > 0 && (await getInstantPause()).paused) return { status: 'paused' };
  if (price > 0 && (input.priceMicros === undefined || input.priceMicros < price)) {
    return said(id, `${app} costs ${dollars(price)} a use now, which is not the price this was asked at, so nothing was done and nothing was charged. Tell them the price in one short line; it can be asked again.`);
  }
  const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? (params.arguments as Record<string, unknown>) : {};

  // Anything cut off earlier is finished first, so it never counts against this use
  await sweepAddedUses(new Date(), 5).catch((error) => console.error('[AddedApps] Could not finish earlier uses:', whyNot(error)));

  if (input.signal?.aborted || Date.now() >= deadline) return said(id, `${app} didn’t answer.${price > 0 ? ' Nothing was charged.' : ''}`);

  // The record comes first: a call id runs once, here or on any other Orbit server, and after a restart
  const useId = randomUUID();
  let use: Use;
  try {
    use = await prisma.addedAppUse.create({
      // With no task from the bot server, the use is a task of its own
      data: { id: useId, entryKey: found.entry.key, personId: input.ownerId, botId: input.botId, callId: input.callId, tool: action.name, priceMicros: price, taskKey: input.taskKey ?? holdKeyOf(useId), state: price > 0 ? 'holding' : 'free' },
      select: useFields,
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
      taskKey: use.taskKey,
      charge: { class: 'instant', route: 'added_app', provider: found.entry.key, priceVersion: String(price) },
    });
    if (!held.ok) {
      // Nothing was sent. A hold may have landed all the same: the record goes only when the books say nothing is held, and
      // otherwise the sweep finds it and gives the hold back
      const released = held.reason === 'unavailable' ? await funds.release({ key: holdKeyOf(use.id) }) : null;
      if (!released || released.ok || released.none) await prisma.addedAppUse.delete({ where: { id: use.id } });
      return said(id, refusalWords(held, price, app));
    }
    await prisma.addedAppUse.update({ where: { id: use.id }, data: { state: 'held' } });
  }

  const timeoutMs = deadline - Date.now();
  let result: Record<string, unknown> | null = null;
  let dispatched = false;
  try {
    if (timeoutMs > 0 && !input.signal?.aborted) {
      const onDispatch = () => { dispatched = true; };
      result = await withAppServer(found.server, { timeoutMs, deadline, signal: input.signal, onDispatch }, (session) => session.request('tools/call', { name: action.name, arguments: args }));
    }
  } catch (error) {
    if (!(error instanceof McpCallError)) console.error('[AddedApps] A call could not be made:', whyNot(error));
  }

  // Given up on while it ran: the bot server never gets the answer, so nothing is charged
  if (input.signal?.aborted) result = null;
  const worked = !!result && result.isError !== true;
  if (price > 0) {
    // Nothing from here may lose the answer: the person may be charged, and with no answer they would ask, and pay, again.
    // What is left undone, the sweep finishes
    try {
      if (worked) {
        await prisma.addedAppUse.update({ where: { id: use.id }, data: { state: 'answered' } });
      } else {
        if (dispatched) {
          use.state = 'returning';
          await prisma.addedAppUse.update({ where: { id: use.id }, data: { state: use.state } });
        }
        await giveBack(use);
      }
    } catch (error) {
      console.error('[AddedApps] A use is left for the sweep to finish:', whyNot(error));
    }
  } else if (dispatched) {
    // Older "free" rows were created before dispatch, so only a recorded result counts as a step.
    await prisma.addedAppUse.update({ where: { id: use.id }, data: { state: worked ? 'freeWorked' : 'failed' } });
    if (input.taskKey) await settleReceipt(use);
  }
  const nothing = price > 0 ? ' Nothing was charged.' : '';
  if (!result) return said(id, `${app} didn’t answer.${nothing}`);
  if (!worked && price > 0) {
    const content = Array.isArray(result.content) ? result.content : [];
    return { status: 'done', answer: rpc(id, { ...result, content: [...content, { type: 'text', text: nothing.trim() }] }) };
  }
  return { status: 'done', answer: rpc(id, result) };
}

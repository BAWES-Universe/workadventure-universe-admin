import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getBrickLimits } from '@/lib/bot-limits';
import { getAdapter } from '@/lib/app-adapter';
import type { MeterEventInput } from '@/lib/meter-values';
import { recordMeterEvent } from '@/lib/meter';
import { recordAppUseWithinCap } from '@/lib/app-use-cap';
import { POLLED_EVENT_MICROS, TRIGGER_EVENT_MICROS, tierOf } from '@/lib/composio-rates';
import { capExemptConnection, pricedOwn, resolveApp, resolveOnApp } from '@/lib/provider-apps/resolve';
import { clearWakeMaximum } from '@/lib/brick-wake-run';
import { personKeyOf } from '@/lib/meter-values';
import { AccountBusy, WITH_APP, callUnderWay, dueNow, markCall, paidOut, reconcileWake, tryAccountLock, unmarkCall, usable } from '@/lib/brick-wake';

/**
 * What one signed event from a connected App does (lib/app-events/signature.ts checked it came from the provider). It is
 * only a knock: of the whole body, the message's kind and whose subscription it is are read, and nothing else is kept,
 * logged or shown to any Brick. The Brick reads the App itself, as it already may.
 */

export type Received = 'woke' | 'repeated' | 'ignored';

const text = (value: unknown): string | null => (typeof value === 'string' && value && value.length <= 255 ? value : null);
const object = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** The kind of message, the subscription and the account it is about. Null for anything else the provider sends. */
export function readEvent(payload: unknown): { kind: 'arrived' | 'stopped'; triggerId: string; accountId: string; person: string | null; event: string | null } | null {
  const body = object(payload);
  if (body.type === 'composio.trigger.message') {
    const meta = object(body.metadata);
    const triggerId = text(meta.trigger_id);
    const accountId = text(meta.connected_account_id);
    return triggerId && accountId ? { kind: 'arrived', triggerId, accountId, person: text(meta.user_id), event: text(meta.trigger_slug) } : null;
  }
  if (body.type === 'composio.trigger.disabled') {
    const data = object(body.data);
    const triggerId = text(data.id);
    const accountId = text(data.connected_account_id);
    return triggerId && accountId ? { kind: 'stopped', triggerId, accountId, person: text(data.user_id), event: null } : null;
  }
  return null;
}

type Held = Prisma.BrickWakeGetPayload<{ include: typeof HELD }>;
const HELD = { item: { include: { bot: { select: { enabled: true, deletedAt: true, ownerId: true } } } } } as const;

/** What one delivery is priced from, read before any lock is taken. */
interface Priced {
  toolkit: string;
  /** Priced at the own-sign-in rate. */
  own: boolean;
  /** On the person's own key: outside both Limits. */
  exempt: boolean;
  event: string | null;
  botId: string | null;
  /** The provider looks for this event itself: each one delivered costs more. */
  polled?: boolean;
}

async function pricing(wake: Held): Promise<Priced> {
  const grant = await prisma.botMcpServer.findFirst({ where: { id: wake.serverId, botId: wake.item.botId }, include: WITH_APP });
  const connectKind = grant?.connection?.connectKind ?? null;
  const toolkit = grant?.connection?.providerToolkit ?? '';
  return { toolkit, own: toolkit ? pricedOwn(await resolveApp(toolkit), connectKind) : false, exempt: capExemptConnection(connectKind), event: wake.event, botId: wake.item.botId, polled: wake.polled };
}

/**
 * The provider charges for each event it delivers: one line in the books per delivery, as the App's use. `member` is the
 * watch's owner, whose App use it counts toward; null only when no owner is known. `woke: false` on the line says that this
 * delivery woke nothing, so a screen can say so. On the owner's own key it counts toward neither Limit, woken or not.
 */
function line(deliveryId: string, priced: Priced, member: string | null, woke: boolean): MeterEventInput {
  const { toolkit, own, exempt } = priced;
  const price = priced.polled ? POLLED_EVENT_MICROS : TRIGGER_EVENT_MICROS;
  return {
    // Hashed so any delivery id fits the column; the same delivery again is the same line
    eventId: `wake:${createHash('sha256').update(deliveryId).digest('hex')}`,
    kind: 'app_use',
    pool: 'chat',
    occurredAt: new Date(),
    personKey: personKeyOf({ personId: member }),
    personId: member,
    botId: priced.botId,
    brick: true,
    payerKind: 'universe',
    payerPersonId: null,
    route: 'app',
    jobId: null,
    // Not an app step: the cost counts, the number of uses does not
    quantity: 0,
    unit: 'use',
    costMicros: price,
    basis: 'estimated',
    sourceRef: null,
    detail: { toolkit, tool: priced.event, kind: 'trigger', provider: 'composio', listMicros: price, tier: tierOf(toolkit, own).tier, executions: 0, sandboxRuns: 0, zdrCalls: 0, directCalls: 0, ...(exempt ? { capExempt: true } : {}), ...(woke ? {} : { woke: false }) },
  };
}

/** Writes the line under the member's two Limits. False: they are used up, and nothing was written. */
async function charge(tx: Prisma.TransactionClient, deliveryId: string, priced: Priced, ownerId: string): Promise<boolean> {
  const recorded = await recordAppUseWithinCap(line(deliveryId, priced, ownerId, true), new Date(), { exempt: priced.exempt, tx });
  // The books are busy: nothing is decided, and the sender tries this delivery again
  if (recorded.stopped === 'busy') throw new AccountBusy();
  return !recorded.stopped;
}

const receipt = (tx: Prisma.TransactionClient, id: string, receivedAt: Date) => tx.appEventReceipt.createMany({ data: [{ id, receivedAt }], skipDuplicates: true });

/** Whether the provider looks for this kind of event itself: as a watch on it has it, else as the provider lists it. */
async function isPolled(event: string | null, toolkit: string): Promise<boolean> {
  if (!event) return false;
  if ((await prisma.brickWake.count({ where: { event, polled: true } })) > 0) return true;
  if (!toolkit) return false;
  try {
    return !!(await getAdapter()?.triggers?.types(toolkit))?.find((type) => type.slug === event)?.polled;
  } catch (error) {
    console.error('[BrickWake] Could not read what an App’s event costs:', error instanceof Error ? error.message : 'unknown');
    return false;
  }
}

/** For a subscription nothing here holds: the account's App still says what a delivery is priced at, and whose it is. */
async function pricedByAccount(accountId: string, event: string | null): Promise<{ priced: Priced; member: string | null }> {
  const connection = await prisma.appConnection.findFirst({ where: { providerAccountId: accountId }, select: { providerToolkit: true, connectKind: true, ownerId: true } });
  const toolkit = connection?.providerToolkit ?? '';
  const priced: Priced = { toolkit, own: toolkit ? pricedOwn(await resolveApp(toolkit), connection!.connectKind) : false, exempt: capExemptConnection(connection?.connectKind ?? null), event, botId: null, polled: await isPolled(event, toolkit) };
  return { priced, member: connection?.ownerId ?? null };
}

/** A subscription nothing here holds (its Brick or account is gone): ended, so the App stops being asked to send. */
async function endUnknown(deliveryId: string, event: NonNullable<ReturnType<typeof readEvent>>, now: Date): Promise<Received> {
  // A late one for a subscription just ended lands here too
  const { priced, member } = await pricedByAccount(event.accountId, event.event);
  const found = await tryAccountLock(event.accountId, async (tx): Promise<{ answer: Received; token?: string }> => {
    // One may be being set up this moment, and this may be about it
    if (await callUnderWay(tx, event.accountId)) throw new AccountBusy();
    if ((await tx.brickWake.count({ where: { triggerId: event.triggerId, accountId: event.accountId } })) > 0) throw new AccountBusy();
    if ((await receipt(tx, deliveryId, now)).count === 0) return { answer: 'repeated' };
    if (event.kind === 'arrived') await recordMeterEvent(line(deliveryId, priced, member, false), tx);
    if ((await tx.brickWake.count({ where: { triggerId: event.triggerId } })) > 0) return { answer: 'ignored' };
    return { answer: 'ignored', token: await markCall(tx, event.accountId, 'ending', null) };
  });
  if (found.token) {
    // Not held: a failure is tried again with its next event
    try {
      await getAdapter()?.triggers?.remove(event.triggerId);
    } catch (error) {
      console.error('[BrickWake] Could not end an unknown event subscription:', error instanceof Error ? error.message : 'unknown');
    } finally {
      await unmarkCall(prisma, event.accountId, found.token);
    }
  }
  return found.answer;
}

/**
 * The sender gives up after a few tries within seconds, while an account can stay busy far longer. So before it is asked to
 * send again, the watches this is about that are on with nothing waiting are noted as not having heard: if no retry gets
 * through, one look follows (lib/brick-wake). A retry that wakes them clears it.
 */
async function noteUnheard(event: NonNullable<ReturnType<typeof readEvent>>): Promise<void> {
  // The mark first: a subscription being made is saved before its mark goes, so one of the two reads finds the watch
  const call = await callUnderWay(prisma, event.accountId);
  const held = await prisma.brickWake.findMany({ where: { triggerId: event.triggerId, accountId: event.accountId }, select: { itemId: true, event: true } });
  const about = held.map((wake) => wake.itemId);
  if (call?.kind === 'making' && call.itemId) {
    // With nothing holding the subscription it may be the one being made; otherwise that one shares it if the event is the same
    const shares = held.length === 0 || (await prisma.brickWake.count({ where: { itemId: call.itemId, event: { in: held.flatMap((wake) => (wake.event ? [wake.event] : [])) } } })) > 0;
    if (shares) about.push(call.itemId);
  }
  const on = await prisma.brickItem.findMany({ where: { id: { in: about }, state: 'on', ...(event.person ? { ownerId: event.person } : {}) }, select: { id: true } });
  // "Nothing waiting" is asked by the write itself: an event being taken this moment is waited for, and then counts
  await prisma.brickWake.updateMany({ where: { itemId: { in: on.map((item) => item.id) }, arrivedAt: null }, data: { unheard: true } });
}

/**
 * The provider charged for a delivery whether or not it could be taken, and it may never be sent again: it is in the books now,
 * as one that woke nothing, with no receipt, so a retry is still taken. The retry that wakes by it takes that mark off the line.
 */
async function noteCost(deliveryId: string, event: NonNullable<ReturnType<typeof readEvent>>): Promise<void> {
  if (event.kind !== 'arrived') return;
  const wakes = await prisma.brickWake.findMany({ where: { triggerId: event.triggerId, accountId: event.accountId }, include: HELD });
  const about = wakes.find((wake) => event.person === null || event.person === wake.item.ownerId) ?? wakes[0];
  const { priced, member } = about ? { priced: await pricing(about), member: about.item.ownerId } : await pricedByAccount(event.accountId, event.event);
  await recordMeterEvent(line(deliveryId, priced, member, false));
}

/** The line a busy account left for this delivery now says what it did: it woke this Brick. */
async function nowWoke(tx: Prisma.TransactionClient, deliveryId: string, priced: Priced, ownerId: string): Promise<void> {
  const { eventId, detail } = line(deliveryId, priced, ownerId, true);
  await tx.meterEvent.updateMany({ where: { eventId, detail: { path: ['woke'], equals: false } }, data: { botId: priced.botId, detail: detail as Prisma.InputJsonValue } });
}

/** Throws AccountBusy when it cannot be taken just now: the sender is to send it again. */
export async function receiveEvent(deliveryId: string, payload: unknown, now: Date = new Date()): Promise<Received> {
  const event = readEvent(payload);
  if (!event) return 'ignored';
  try {
    return await takeEvent(deliveryId, event, now);
  } catch (error) {
    if (error instanceof AccountBusy) {
      await noteUnheard(event).catch((failed) => console.error('[BrickWake] Could not note an event not taken:', failed instanceof Error ? failed.message : 'unknown'));
      await noteCost(deliveryId, event).catch((failed) => console.error('[BrickWake] Could not count an event not taken:', failed instanceof Error ? failed.message : 'unknown'));
    }
    throw error;
  }
}

async function takeEvent(deliveryId: string, event: NonNullable<ReturnType<typeof readEvent>>, now: Date): Promise<Received> {
  if (await prisma.appEventReceipt.findUnique({ where: { id: deliveryId }, select: { id: true } })) return 'repeated';
  const wakes = await prisma.brickWake.findMany({ where: { triggerId: event.triggerId, accountId: event.accountId }, include: HELD });
  if (wakes.length === 0) return endUnknown(deliveryId, event, now);
  const mine = wakes.filter((wake) => event.person === null || event.person === wake.item.ownerId);
  /** Another watch of this account may be being set up, or have finished since the watches were read: it is to hear this too. */
  const notWhileMaking = async (tx: Prisma.TransactionClient) => {
    if ((await callUnderWay(tx, event.accountId))?.kind === 'making') throw new AccountBusy();
    const joined = await tx.brickWake.count({ where: { triggerId: event.triggerId, accountId: event.accountId, itemId: { notIn: wakes.map((wake) => wake.itemId) } } });
    if (joined > 0) throw new AccountBusy();
  };

  // The provider stopped the subscription itself (a sign-in that ran out): it is away until it can be made again
  if (event.kind === 'stopped') {
    return tryAccountLock(event.accountId, async (tx): Promise<Received> => {
      await notWhileMaking(tx);
      if ((await receipt(tx, deliveryId, now)).count === 0) return 'repeated';
      // Only those still on the subscription this is about: one that has moved to another keeps it
      const still = { itemId: { in: mine.map((wake) => wake.itemId) }, triggerId: event.triggerId, accountId: event.accountId };
      await tx.brickWake.updateMany({ where: { ...still, awaySince: null }, data: { awaySince: now, awayUntil: null } });
      // The look after being away covers anything not heard before
      await tx.brickWake.updateMany({ where: still, data: { triggerId: null, accountId: null, ending: false, unheard: false } });
      return 'ignored';
    });
  }

  // Those the Brick's use of the App still stands for, and what each is priced from. Read before the lock is held
  const standing: { wake: Held; priced: Priced }[] = [];
  for (const wake of [...mine].sort((a, b) => a.itemId.localeCompare(b.itemId))) {
    const { item } = wake;
    if (item.state !== 'on' || !item.bot.enabled || item.bot.deletedAt || item.bot.ownerId !== item.ownerId) continue;
    const grant = await prisma.botMcpServer.findFirst({ where: { id: wake.serverId, botId: item.botId }, include: WITH_APP });
    if (!grant || !usable(grant)) continue;
    const toolkit = grant.connection?.providerToolkit;
    if (toolkit && !(await resolveOnApp(toolkit))) continue;
    standing.push({ wake, priced: await pricing(wake) });
  }
  // For a delivery that wakes nothing: still paid for, and counted toward the owner's App use
  const unwoken = standing[0]?.priced ?? (await pricing(mine[0] ?? wakes[0]));
  const { ownerId } = (mine[0] ?? wakes[0]).item;
  const { shortestRepeat } = await getBrickLimits();

  // Who it wakes, the charge and the mark are one step, so two events at once never charge for one look
  const received = await tryAccountLock(event.accountId, async (tx): Promise<Received> => {
    await notWhileMaking(tx);
    if ((await receipt(tx, deliveryId, now)).count === 0) return 'repeated';
    const listening: ((typeof standing)[number] & { resting: boolean })[] = [];
    for (const one of standing) {
      const { itemId } = one.wake;
      // The item first, then what wakes it: the order every other writer takes
      const on = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "brick_items" WHERE "id" = ${itemId} AND "state" = 'on' FOR UPDATE`;
      const found = on.length ? await tx.brickWake.findUnique({ where: { itemId } }) : null;
      // Moved to another subscription since it was looked up: this delivery is not about it
      const current = found?.triggerId === event.triggerId && found.accountId === event.accountId ? found : null;
      // A look already owed with nothing known to have arrived now has an arrival to tell of. It is owed either way, so this costs nothing
      if (current && current.arrivedAt !== null && current.catchUp) await tx.brickWake.update({ where: { itemId }, data: { arrivedAt: now, catchUp: false } });
      if (current && one.priced.exempt) await clearWakeMaximum(tx, current);
      // One already waiting to be looked at needs no more, and no more are paid for in a day than the owner's most
      if (!current || current.arrivedAt !== null || (await paidOut(tx, itemId, current.maxPerDay, now))) continue;
      listening.push({ ...one, resting: current.restingUntil !== null && current.restingUntil > now });
    }
    const [payer] = listening;
    // One delivery, one line, however many watches share the subscription
    if (!payer || !(await charge(tx, deliveryId, payer.priced, payer.wake.item.ownerId))) {
      await recordMeterEvent(line(deliveryId, payer?.priced ?? unwoken, ownerId, false), tx);
      // The App use Limits are used up: it rests, and looks once when there is room again
      if (payer) await tx.brickWake.updateMany({ where: { itemId: { in: listening.map((one) => one.wake.itemId) } }, data: { restingUntil: new Date(now.getTime() + shortestRepeat * 60 * 1000), unheard: true } });
      return 'ignored';
    }
    await nowWoke(tx, deliveryId, payer.priced, payer.wake.item.ownerId);
    await tx.appEventReceipt.update({ where: { id: deliveryId }, data: { itemId: payer.wake.itemId } });
    for (const { wake, resting } of listening) {
      await tx.brickWake.update({ where: { itemId: wake.itemId }, data: { arrivedAt: now, catchUp: false, unheard: false } });
      if (!resting) await dueNow(tx, wake.itemId, now);
    }
    return listening.some((one) => !one.resting) ? 'woke' : 'ignored';
  });

  // Each is put in step: one now waiting, or skipped because its App is switched off or it may not hear, is sent no more.
  // A call already under way for the account is not waited for: it, or the next look for due work, puts things right
  if (received !== 'repeated') {
    for (const { itemId } of mine) {
      await reconcileWake(itemId, now, { wait: false }).catch((error) => console.error('[BrickWake] Could not put a watch in step:', error instanceof Error ? error.message : 'unknown'));
    }
  }
  return received;
}

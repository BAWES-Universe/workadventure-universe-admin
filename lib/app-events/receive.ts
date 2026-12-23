import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getBrickLimits } from '@/lib/bot-limits';
import { getAdapter } from '@/lib/app-adapter';
import type { MeterEventInput } from '@/lib/meter-values';
import { recordMeterEvent } from '@/lib/meter';
import { recordAppUseWithinCap } from '@/lib/app-use-cap';
import { TRIGGER_EVENT_MICROS, tierOf } from '@/lib/composio-rates';
import { capExemptConnection, pricedOwn, resolveApp, resolveOnApp } from '@/lib/provider-apps/resolve';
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
export function readEvent(payload: unknown): { kind: 'arrived' | 'stopped'; triggerId: string; accountId: string; person: string | null } | null {
  const body = object(payload);
  if (body.type === 'composio.trigger.message') {
    const meta = object(body.metadata);
    const triggerId = text(meta.trigger_id);
    const accountId = text(meta.connected_account_id);
    return triggerId && accountId ? { kind: 'arrived', triggerId, accountId, person: text(meta.user_id) } : null;
  }
  if (body.type === 'composio.trigger.disabled') {
    const data = object(body.data);
    const triggerId = text(data.id);
    const accountId = text(data.connected_account_id);
    return triggerId && accountId ? { kind: 'stopped', triggerId, accountId, person: text(data.user_id) } : null;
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
}

async function pricing(wake: Held): Promise<Priced> {
  const grant = await prisma.botMcpServer.findFirst({ where: { id: wake.serverId, botId: wake.item.botId }, include: WITH_APP });
  const connectKind = grant?.connection?.connectKind ?? null;
  const toolkit = grant?.connection?.providerToolkit ?? '';
  return { toolkit, own: toolkit ? pricedOwn(await resolveApp(toolkit), connectKind) : false, exempt: capExemptConnection(connectKind), event: wake.event, botId: wake.item.botId };
}

/**
 * The provider charges for each event it delivers: one line in the books per delivery, as the App's use. `member` is who it
 * counts against. With nobody (it woke nothing) it is Universe's own cost: in the month's total, in no person's.
 */
function line(deliveryId: string, priced: Priced, member: string | null): MeterEventInput {
  const { toolkit, own, exempt } = priced;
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
    costMicros: TRIGGER_EVENT_MICROS,
    basis: 'estimated',
    sourceRef: null,
    detail: { toolkit, tool: priced.event, kind: 'trigger', provider: 'composio', listMicros: TRIGGER_EVENT_MICROS, tier: tierOf(toolkit, own).tier, executions: 0, sandboxRuns: 0, zdrCalls: 0, directCalls: 0, ...(exempt ? { capExempt: true } : {}) },
  };
}

/** Writes the line under the member's two Limits. False: they are used up, and nothing was written. */
async function charge(tx: Prisma.TransactionClient, deliveryId: string, priced: Priced, ownerId: string): Promise<boolean> {
  const recorded = await recordAppUseWithinCap(line(deliveryId, priced, ownerId), new Date(), { exempt: priced.exempt, tx });
  // The books are busy: nothing is decided, and the sender tries this delivery again
  if (recorded.stopped === 'busy') throw new Error('busy');
  return !recorded.stopped;
}

const receipt = (tx: Prisma.TransactionClient, id: string, receivedAt: Date) => tx.appEventReceipt.createMany({ data: [{ id, receivedAt }], skipDuplicates: true });

/** A subscription nothing here holds (its Brick or account is gone): ended, so the App stops being asked to send. */
async function endUnknown(deliveryId: string, event: NonNullable<ReturnType<typeof readEvent>>, now: Date): Promise<Received> {
  // A late one for a subscription just ended lands here too: the account's App still says what it is priced at
  const connection = await prisma.appConnection.findFirst({ where: { providerAccountId: event.accountId }, select: { providerToolkit: true, connectKind: true } });
  const toolkit = connection?.providerToolkit ?? '';
  const priced: Priced = { toolkit, own: toolkit ? pricedOwn(await resolveApp(toolkit), connection!.connectKind) : false, exempt: capExemptConnection(connection?.connectKind ?? null), event: null, botId: null };
  const found = await tryAccountLock(event.accountId, async (tx): Promise<{ answer: Received; token?: string }> => {
    // One may be being set up this moment, and this may be about it
    if (await callUnderWay(tx, event.accountId)) throw new AccountBusy();
    if ((await tx.brickWake.count({ where: { triggerId: event.triggerId, accountId: event.accountId } })) > 0) throw new AccountBusy();
    if ((await receipt(tx, deliveryId, now)).count === 0) return { answer: 'repeated' };
    if (event.kind === 'arrived') await recordMeterEvent(line(deliveryId, priced, null), tx);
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

/** Throws AccountBusy when it cannot be taken just now: the sender is to send it again. */
export async function receiveEvent(deliveryId: string, payload: unknown, now: Date = new Date()): Promise<Received> {
  const event = readEvent(payload);
  if (!event) return 'ignored';
  if (await prisma.appEventReceipt.findUnique({ where: { id: deliveryId }, select: { id: true } })) return 'repeated';
  const wakes = await prisma.brickWake.findMany({ where: { triggerId: event.triggerId, accountId: event.accountId }, include: HELD });
  if (wakes.length === 0) return endUnknown(deliveryId, event, now);
  const mine = wakes.filter((wake) => event.person === null || event.person === wake.item.ownerId);
  /** Another watch of this account may be being set up, and is to hear this too. */
  const notWhileMaking = async (tx: Prisma.TransactionClient) => {
    if ((await callUnderWay(tx, event.accountId))?.kind === 'making') throw new AccountBusy();
  };

  // The provider stopped the subscription itself (a sign-in that ran out): it is away until it can be made again
  if (event.kind === 'stopped') {
    return tryAccountLock(event.accountId, async (tx): Promise<Received> => {
      await notWhileMaking(tx);
      if ((await receipt(tx, deliveryId, now)).count === 0) return 'repeated';
      const itemIds = mine.map((wake) => wake.itemId);
      await tx.brickWake.updateMany({ where: { itemId: { in: itemIds }, awaySince: null }, data: { awaySince: now, awayUntil: null } });
      await tx.brickWake.updateMany({ where: { itemId: { in: itemIds } }, data: { triggerId: null, accountId: null } });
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
  // For a delivery that wakes nothing: still paid for, by Universe
  const unwoken = standing[0]?.priced ?? (await pricing(mine[0] ?? wakes[0]));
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
      const current = on.length ? await tx.brickWake.findUnique({ where: { itemId } }) : null;
      // One already waiting to be looked at needs no more, and no more are paid for in a day than the owner's most
      if (!current || current.arrivedAt !== null || (await paidOut(tx, itemId, current.maxPerDay, now))) continue;
      listening.push({ ...one, resting: current.restingUntil !== null && current.restingUntil > now });
    }
    const [payer] = listening;
    // One delivery, one line, however many watches share the subscription
    if (!payer || !(await charge(tx, deliveryId, payer.priced, payer.wake.item.ownerId))) {
      await recordMeterEvent(line(deliveryId, payer?.priced ?? unwoken, null), tx);
      // The App use Limits are used up: it rests, and looks once when there is room again
      if (payer) await tx.brickWake.updateMany({ where: { itemId: { in: listening.map((one) => one.wake.itemId) } }, data: { restingUntil: new Date(now.getTime() + shortestRepeat * 60 * 1000), unheard: true } });
      return 'ignored';
    }
    await tx.appEventReceipt.update({ where: { id: deliveryId }, data: { itemId: payer.wake.itemId } });
    for (const { wake, resting } of listening) {
      await tx.brickWake.update({ where: { itemId: wake.itemId }, data: { arrivedAt: now, catchUp: false } });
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

import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getBrickLimits } from '@/lib/bot-limits';
import { getAdapter } from '@/lib/app-adapter';
import { recordAppUseWithinCap } from '@/lib/app-use-cap';
import { TRIGGER_EVENT_MICROS, tierOf } from '@/lib/composio-rates';
import { capExemptConnection, pricedOwn, resolveApp, resolveOnApp } from '@/lib/provider-apps/resolve';
import { personKeyOf } from '@/lib/meter-values';
import { WITH_APP, dueNow, paidOut, reconcileWake, usable, withAccountLock } from '@/lib/brick-wake';

type Grant = Prisma.BotMcpServerGetPayload<{ include: typeof WITH_APP }>;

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

/** The provider charges for each event it delivers: written in the books as the App's use, under the same two Limits. */
async function charge(tx: Prisma.TransactionClient, deliveryId: string, wake: Held, grant: Grant, app: Awaited<ReturnType<typeof resolveApp>>): Promise<boolean> {
  const toolkit = grant.connection?.providerToolkit;
  if (!toolkit) return true;
  const own = pricedOwn(app, grant.connection!.connectKind);
  const recorded = await recordAppUseWithinCap(
    {
      // Hashed so any delivery id fits the column; the same delivery again is the same line
      eventId: `wake:${createHash('sha256').update(deliveryId).digest('hex')}`,
      kind: 'app_use',
      pool: 'chat',
      occurredAt: new Date(),
      personKey: personKeyOf({ personId: wake.item.ownerId }),
      personId: wake.item.ownerId,
      botId: wake.item.botId,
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
      detail: { toolkit, tool: wake.event, kind: 'trigger', provider: 'composio', listMicros: TRIGGER_EVENT_MICROS, tier: tierOf(toolkit, own).tier, executions: 0, sandboxRuns: 0, zdrCalls: 0, directCalls: 0 },
    },
    new Date(),
    { exempt: capExemptConnection(grant.connection!.connectKind), tx },
  );
  // The books are busy: nothing is decided, and the sender tries this delivery again
  if (recorded.stopped === 'busy') throw new Error('busy');
  return !recorded.stopped;
}

export async function receiveEvent(deliveryId: string, payload: unknown, now: Date = new Date()): Promise<Received> {
  const event = readEvent(payload);
  if (!event) return 'ignored';
  if (await prisma.appEventReceipt.findUnique({ where: { id: deliveryId }, select: { id: true } })) return 'repeated';
  const named = { triggerId: event.triggerId, accountId: event.accountId };
  let wakes = await prisma.brickWake.findMany({ where: named, include: HELD });
  if (wakes.length === 0) {
    // One may be being set up this moment: looked for again once none of this account's is being made or ended
    wakes = await withAccountLock(event.accountId, async (tx) => {
      const found = await tx.brickWake.findMany({ where: named, include: HELD });
      // A subscription nothing here holds (its Brick or account is gone): ended, so the App stops being asked to send
      if (found.length === 0 && !(await tx.brickWake.count({ where: { triggerId: event.triggerId } }))) {
        await getAdapter()?.triggers?.remove(event.triggerId).catch(() => undefined);
      }
      return found;
    });
    if (wakes.length === 0) return 'ignored';
  }
  const mine = wakes.filter((wake) => event.person === null || event.person === wake.item.ownerId);
  const receipt = (tx: Prisma.TransactionClient) => tx.appEventReceipt.createMany({ data: [{ id: deliveryId, receivedAt: now }], skipDuplicates: true });

  // The provider stopped the subscription itself (a sign-in that ran out): it is away until it can be made again
  if (event.kind === 'stopped') {
    return withAccountLock(event.accountId, async (tx): Promise<Received> => {
      if ((await receipt(tx)).count === 0) return 'repeated';
      const itemIds = mine.map((wake) => wake.itemId);
      await tx.brickWake.updateMany({ where: { itemId: { in: itemIds }, awaySince: null }, data: { awaySince: now, awayUntil: null } });
      await tx.brickWake.updateMany({ where: { itemId: { in: itemIds } }, data: { triggerId: null, accountId: null } });
      return 'ignored';
    });
  }

  // Those the Brick's use of the App still stands for. Read before the lock is held
  const standing: { wake: Held; grant: Grant; app: Awaited<ReturnType<typeof resolveApp>> }[] = [];
  for (const wake of [...mine].sort((a, b) => a.itemId.localeCompare(b.itemId))) {
    const { item } = wake;
    if (item.state !== 'on' || !item.bot.enabled || item.bot.deletedAt || item.bot.ownerId !== item.ownerId) continue;
    const grant = await prisma.botMcpServer.findFirst({ where: { id: wake.serverId, botId: item.botId }, include: WITH_APP });
    if (!grant || !usable(grant)) continue;
    const toolkit = grant.connection?.providerToolkit;
    if (toolkit && !(await resolveOnApp(toolkit))) continue;
    standing.push({ wake, grant, app: toolkit ? await resolveApp(toolkit) : null });
  }
  const { shortestRepeat } = await getBrickLimits();

  // Who it wakes, the charge and the mark are one step, so two events at once never charge for one look
  const received = await withAccountLock(event.accountId, async (tx): Promise<Received> => {
    if ((await receipt(tx)).count === 0) return 'repeated';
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
    if (listening.length === 0) return 'ignored';
    const [payer] = listening;
    // One delivery, one charge, however many watches share the subscription
    if (!(await charge(tx, deliveryId, payer.wake, payer.grant, payer.app))) {
      // The App use Limits are used up: it rests, and no look is owed for what was not paid for
      await tx.brickWake.updateMany({ where: { itemId: { in: listening.map((one) => one.wake.itemId) } }, data: { restingUntil: new Date(now.getTime() + shortestRepeat * 60 * 1000) } });
      return 'ignored';
    }
    await tx.appEventReceipt.update({ where: { id: deliveryId }, data: { itemId: payer.wake.itemId } });
    for (const { wake, resting } of listening) {
      await tx.brickWake.update({ where: { itemId: wake.itemId }, data: { arrivedAt: now } });
      if (!resting) await dueNow(tx, wake.itemId, now);
    }
    return listening.some((one) => !one.resting) ? 'woke' : 'ignored';
  });

  // Each is put in step: one now waiting, or skipped because its App is switched off or it may not hear, is sent no more
  if (received !== 'repeated') {
    for (const { itemId } of mine) {
      await reconcileWake(itemId, now).catch((error) => console.error('[BrickWake] Could not put a watch in step:', error instanceof Error ? error.message : 'unknown'));
    }
  }
  return received;
}

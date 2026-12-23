import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getBrickLimits } from '@/lib/bot-limits';
import { getAdapter } from '@/lib/app-adapter';
import { recordAppUseWithinCap } from '@/lib/app-use-cap';
import { TRIGGER_EVENT_MICROS, tierOf } from '@/lib/composio-rates';
import { capExemptConnection, pricedOwn, resolveApp, resolveOnApp } from '@/lib/provider-apps/resolve';
import { personKeyOf } from '@/lib/meter-values';
import { WITH_APP, dueNow, reconcileWake, usable } from '@/lib/brick-wake';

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

/** The provider charges for each event it delivers: written in the books as the App's use, under the same two Limits. */
async function charge(deliveryId: string, wake: { event: string | null; itemId: string; item: { ownerId: string; botId: string } }, grant: Grant): Promise<boolean> {
  const toolkit = grant.connection?.providerToolkit;
  if (!toolkit) return true;
  const own = pricedOwn(await resolveApp(toolkit), grant.connection!.connectKind);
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
    { exempt: capExemptConnection(grant.connection!.connectKind) },
  );
  // The books are busy: nothing is decided, and the sender tries this delivery again
  if (recorded.stopped === 'busy') throw new Error('busy');
  return !recorded.stopped;
}

export async function receiveEvent(deliveryId: string, payload: unknown, now: Date = new Date()): Promise<Received> {
  const event = readEvent(payload);
  if (!event) return 'ignored';
  if (await prisma.appEventReceipt.findUnique({ where: { id: deliveryId }, select: { id: true } })) return 'repeated';
  const wakes = await prisma.brickWake.findMany({
    where: { triggerId: event.triggerId, accountId: event.accountId },
    include: { item: { include: { bot: { select: { enabled: true, deletedAt: true, ownerId: true } } } } },
  });
  // A subscription nothing here holds (its Brick or account is gone): ended, so the App stops being asked to send
  if (wakes.length === 0) {
    if (!(await prisma.brickWake.count({ where: { triggerId: event.triggerId } }))) {
      await getAdapter()?.triggers?.remove(event.triggerId).catch(() => undefined);
    }
    return 'ignored';
  }
  const mine = wakes.filter((wake) => event.person === null || event.person === wake.item.ownerId);

  // Those that can be woken by this right now, each with the Brick's use of the App still standing
  const listening: { wake: (typeof mine)[number]; grant: Grant; resting: boolean }[] = [];
  const stopped: string[] = [];
  if (event.kind === 'arrived') {
    for (const wake of mine) {
      const resting = wake.restingUntil !== null && wake.restingUntil > now;
      const { item } = wake;
      if (item.state !== 'on' || !item.bot.enabled || item.bot.deletedAt || item.bot.ownerId !== item.ownerId || (resting && wake.arrivedAt !== null)) continue;
      const grant = await prisma.botMcpServer.findFirst({ where: { id: wake.serverId, botId: item.botId }, include: WITH_APP });
      if (!grant || !usable(grant)) continue;
      const toolkit = grant.connection?.providerToolkit;
      if (toolkit && !(await resolveOnApp(toolkit))) continue;
      listening.push({ wake, grant, resting });
    }
    // One delivery, one charge, however many watches share the subscription
    if (listening.length > 0 && !(await charge(deliveryId, listening[0].wake, listening[0].grant))) {
      // The App use Limits are used up: it rests, so nothing more is delivered or charged, and looks once after
      const { shortestRepeat } = await getBrickLimits();
      stopped.push(...listening.map((one) => one.wake.itemId));
      await prisma.brickWake.updateMany({ where: { itemId: { in: stopped } }, data: { restingUntil: new Date(now.getTime() + shortestRepeat * 60 * 1000), arrivedAt: now } });
      listening.length = 0;
    }
  } else stopped.push(...mine.map((wake) => wake.itemId));

  const first = await prisma.$transaction(async (tx) => {
    const { count } = await tx.appEventReceipt.createMany({ data: [{ id: deliveryId, receivedAt: now }], skipDuplicates: true });
    if (count === 0) return false;
    for (const { wake, resting } of listening) {
      // The first one not yet looked at is the one a run is about; more that come before it runs are the same look
      await tx.brickWake.updateMany({ where: { itemId: wake.itemId, arrivedAt: null }, data: { arrivedAt: now } });
      if (!resting) await dueNow(tx, wake.itemId, now);
    }
    // The provider stopped the subscription itself (a sign-in that ran out): it is away until it can be made again
    if (event.kind === 'stopped') await tx.brickWake.updateMany({ where: { itemId: { in: stopped }, awaySince: null }, data: { awaySince: now, awayUntil: null } });
    return true;
  });
  if (!first) return 'repeated';
  if (event.kind === 'stopped') await prisma.brickWake.updateMany({ where: { itemId: { in: stopped } }, data: { triggerId: null, accountId: null } });
  // A resting one has now heard its one thing: its subscription ends until the rest is over
  else for (const itemId of [...stopped, ...listening.filter((one) => one.resting).map((one) => one.wake.itemId)]) await reconcileWake(itemId, now);
  return listening.some((one) => !one.resting) ? 'woke' : 'ignored';
}

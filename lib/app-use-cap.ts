import { prisma } from '@/lib/db';
import { extraFor } from '@/lib/limit-extras';
import { getMeterSettings, recordMeterEvent, type RecordedEvent } from '@/lib/meter';
import { recordLimitStop } from '@/lib/limit-stops';
import { monthOf, type MeterEventInput } from '@/lib/meter-values';

/**
 * A spending stop for the use of connected ready-made Apps that Universe pays for (audit F3). Every other paid step already takes room
 * or credit before it spends; this one only wrote its use to the books. Its price is known before the call goes out (the provider's list
 * price, lib/composio-rates.ts), so the line in the books IS the reservation: it is written first, under one lock, and only if the month's
 * total and the person's own total still fit under the two Limits. Over either, nothing is written and the call is not made.
 *
 *  - `appUseCeilingMicros`: the most Universe may pay for this use, all people together, in a calendar month (UTC).
 *  - `appUseMemberCeilingMicros`: the most of that for one person.
 *
 * A Limit that is empty stops everything that costs: nothing is assumed (0 is a pause for the same reason). A free step (a lookup, a
 * price of 0) and a step whose price is not ours to know are never stopped here.
 */

/** `paused`: the Limit that stopped it is set to nothing, so next month brings none back. */
export type AppUseWritten = RecordedEvent & { stopped?: 'month' | 'person' | 'not_set' | 'busy'; paused?: true };

/**
 * An App used with the person's OWN key (`exempt`) is never stopped here and is not counted toward either Limit (decision D4, from the
 * 26 Nov rule that own keys are never limited): Universe still pays the small per-use fee, so it is written to the books in full, priced
 * at the own-sign-in rate, and marked (`detail.capExempt`) so the totals below leave it out.
 */
export async function recordAppUseWithinCap(event: MeterEventInput, now: Date = new Date(), options: { exempt?: boolean } = {}): Promise<AppUseWritten> {
  const price = event.costMicros;
  try {
    // A free step, one on the person's own key and one not paid by Universe are written as they are, with no check of the Limits
    if (options.exempt || price === null || price <= 0 || event.payerKind !== 'universe') return await recordMeterEvent(event);
    const written = await countedUnderLock(event, price, now);
    // Kept after the lock is let go, so an admin can see which limit turned people away
    if (written.stopped && written.stopped !== 'busy') await recordLimitStop({ product: 'apps', item: toolkitOf(event), personId: event.personId ?? null, botId: event.botId ?? null, reason: written.stopped }, now);
    return written;
  } catch (error) {
    // The lock or the books did not answer in time (or the write itself failed): the use is held back (nothing was called), never let through unchecked and never a server error
    console.error('[AppUseCap] Could not check the limits:', error instanceof Error ? error.message : 'unknown');
    return { recorded: false, conflict: false, stopped: 'busy' };
  }
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

const toolkitOf = (event: MeterEventInput): string | null => {
  const toolkit = (event.detail as { toolkit?: unknown } | null | undefined)?.toolkit;
  return typeof toolkit === 'string' ? toolkit : null;
};

/** Whether one more use at this price fits under both Limits right now: null when it does, else which one stops it. Reads only. */
async function stoppedBy(tx: Tx | typeof prisma, personId: string | null, price: number, now: Date): Promise<'month' | 'person' | 'not_set' | null> {
  const settings = await getMeterSettings(tx);
  if (settings.appUseCeilingMicros === null || settings.appUseMemberCeilingMicros === null) return 'not_set';
  const month = monthOf(now);
  // The books' own total of this month's paid App uses, without the ones on a person's own key (marked on the line when it was written)
  const sum = async (personKey: string | null): Promise<number> => {
    const rows = await tx.$queryRaw<{ total: bigint | null }[]>`
      SELECT COALESCE(SUM("cost_micros"), 0)::bigint AS total FROM "meter_events"
      WHERE "pool" = 'chat' AND "kind" = 'app_use' AND "route" = 'app' AND "payer_kind" = 'universe'
        AND "occurred_at" >= ${month.start} AND "occurred_at" < ${month.end}
        AND COALESCE("detail"->>'capExempt', 'false') <> 'true'
        AND (${personKey}::text IS NULL OR "person_key" = ${personKey})`;
    return Number(rows[0]?.total ?? 0);
  };
  const [all, mine] = await Promise.all([sum(null), personId ? sum(`person:${personId}`) : Promise.resolve(null)]);
  if (all + price > settings.appUseCeilingMicros) return 'month';
  if (mine !== null && personId && mine + price > settings.appUseMemberCeilingMicros + (await extraFor(personId, 'apps', now, tx))) return 'person';
  return null;
}

/** Whether paid App use is off for this person, not merely used up: a Limit is nothing or not set, so next month brings none. */
export async function appUseIsOff(personId: string, now: Date = new Date()): Promise<boolean> {
  const settings = await getMeterSettings(prisma);
  if (!settings.appUseCeilingMicros) return true;
  if (settings.appUseMemberCeilingMicros === null) return true;
  return settings.appUseMemberCeilingMicros + (await extraFor(personId, 'apps', monthOf(now).end, prisma)) === 0;
}

/**
 * Whether a paid App step for this person would be let through now, so a job is not sent to an App that the spending stop would refuse
 * (the call itself still takes its room under the lock; this only reads). A free step always fits. A read that fails counts as no room.
 */
export async function appUseHasRoom(personId: string | null, priceMicros: number, now: Date = new Date()): Promise<boolean> {
  if (priceMicros <= 0) return true;
  try {
    // Only reads, and records no stop: choosing another route turns nobody away
    return (await stoppedBy(prisma, personId, priceMicros, now)) === null;
  } catch (error) {
    console.error('[AppUseCap] Could not check the limits:', error instanceof Error ? error.message : 'unknown');
    return false;
  }
}

async function countedUnderLock(event: MeterEventInput, price: number, now: Date): Promise<AppUseWritten> {
  return prisma.$transaction(async (tx) => {
    // One at a time for everyone: two calls at the same moment cannot both read the same total and both pass
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('app-use:cap'))`;
    // A call id seen before is a retry: it answers as one, and is never stopped for what it already counted
    const seen = await tx.meterEvent.findUnique({ where: { eventId: event.eventId }, select: { id: true } });
    if (seen) return recordMeterEvent(event, tx);
    const stopped = await stoppedBy(tx, event.personId ?? null, price, now);
    if (stopped) {
      const settings = await getMeterSettings(tx);
      // The person's limit comes back next month when their usual amount, or an extra still running then, is more than nothing
      const limit = stopped === 'month' ? settings.appUseCeilingMicros
        : stopped === 'person' ? (settings.appUseMemberCeilingMicros ?? 0) + (await extraFor(event.personId as string, 'apps', monthOf(now).end, tx))
        : null;
      return { recorded: false, conflict: false, stopped, ...(limit === 0 && { paused: true as const }) };
    }
    return recordMeterEvent(event, tx);
  }, { maxWait: 10_000, timeout: 20_000 });
}

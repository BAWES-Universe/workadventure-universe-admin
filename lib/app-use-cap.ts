import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getMeterSettings, recordMeterEvent, type RecordedEvent } from '@/lib/meter';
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

export type AppUseWritten = RecordedEvent & { stopped?: 'month' | 'person' | 'not_set' | 'busy' };

/**
 * An App used with the person's OWN key (`exempt`) is never stopped here and is not counted toward either Limit (decision D4, from the
 * 26 Nov rule that own keys are never limited): Universe still pays the small per-use fee, so it is written to the books in full, priced
 * at the own-sign-in rate, and marked (`detail.capExempt`) so the totals below leave it out.
 */
export async function recordAppUseWithinCap(event: MeterEventInput, now: Date = new Date(), options: { exempt?: boolean; tx?: Tx } = {}): Promise<AppUseWritten> {
  const price = event.costMicros;
  try {
    // A free step, one on the person's own key and one not paid by Universe are written as they are, with no check of the Limits
    if (options.exempt || price === null || price <= 0 || event.payerKind !== 'universe') return await recordMeterEvent(event, options.tx);
    // A caller that records it together with what it is for hands its own transaction
    if (options.tx) return await countedUnderLock(options.tx, event, price, now);
    return await prisma.$transaction((tx) => countedUnderLock(tx, event, price, now), { maxWait: 10_000, timeout: 20_000 });
  } catch (error) {
    // The lock or the books did not answer in time (or the write itself failed): the use is held back (nothing was called), never let through unchecked and never a server error
    console.error('[AppUseCap] Could not check the limits:', error instanceof Error ? error.message : 'unknown');
    return { recorded: false, conflict: false, stopped: 'busy' };
  }
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** The books' own lines of this month's paid App uses, without the ones on a person's own key (marked on the line when it was written). */
function countedUses(now: Date): Prisma.Sql {
  const month = monthOf(now);
  return Prisma.sql`"pool" = 'chat' AND "kind" = 'app_use' AND "route" = 'app' AND "payer_kind" = 'universe'
    AND "occurred_at" >= ${month.start} AND "occurred_at" < ${month.end}
    AND COALESCE("detail"->>'capExempt', 'false') <> 'true'`;
}

/** Whether one more use at this price fits under both Limits right now: null when it does, else which one stops it. Reads only. */
async function stoppedBy(tx: Tx | typeof prisma, personId: string | null, price: number, now: Date): Promise<'month' | 'person' | 'not_set' | null> {
  const settings = await getMeterSettings(tx);
  if (settings.appUseCeilingMicros === null || settings.appUseMemberCeilingMicros === null) return 'not_set';
  const counted = countedUses(now);
  const sum = async (personKey: string | null): Promise<number> => {
    const rows = await tx.$queryRaw<{ total: bigint | null }[]>`
      SELECT COALESCE(SUM("cost_micros"), 0)::bigint AS total FROM "meter_events"
      WHERE ${counted}
        AND (${personKey}::text IS NULL OR "person_key" = ${personKey})`;
    return Number(rows[0]?.total ?? 0);
  };
  const [all, mine] = await Promise.all([sum(null), personId ? sum(`person:${personId}`) : Promise.resolve(null)]);
  if (all + price > settings.appUseCeilingMicros) return 'month';
  if (mine !== null && mine + price > settings.appUseMemberCeilingMicros) return 'person';
  return null;
}

/** Which Limit stops a paid use at this price right now, or null. Throws when the books can't be read, so a fault is never told as "used up". */
export async function appUseStoppedBy(personId: string | null, priceMicros: number, now: Date = new Date()): Promise<'month' | 'person' | 'not_set' | null> {
  return priceMicros <= 0 ? null : stoppedBy(prisma, personId, priceMicros, now);
}

/**
 * Whether a paid App step for this person would be let through now, so a job is not sent to an App that the spending stop would refuse
 * (the call itself still takes its room under the lock; this only reads). A free step always fits. A read that fails counts as no room.
 */
export async function appUseHasRoom(personId: string | null, priceMicros: number, now: Date = new Date()): Promise<boolean> {
  if (priceMicros <= 0) return true;
  try {
    return (await stoppedBy(prisma, personId, priceMicros, now)) === null;
  } catch (error) {
    console.error('[AppUseCap] Could not check the limits:', error instanceof Error ? error.message : 'unknown');
    return false;
  }
}

/**
 * Which of these people have no room for one more paid use at this price, read in one go for a sweep over many. Reads only, and
 * throws when the books can't be read.
 */
export async function appUseWithoutRoom(personIds: readonly string[], priceMicros: number, now: Date = new Date()): Promise<string[]> {
  if (priceMicros <= 0 || personIds.length === 0) return [];
  const settings = await getMeterSettings();
  const { appUseCeilingMicros: all, appUseMemberCeilingMicros: each } = settings;
  if (all === null || each === null || priceMicros > each) return [...personIds];
  const counted = countedUses(now);
  const [total] = await prisma.$queryRaw<{ total: bigint | null }[]>`SELECT COALESCE(SUM("cost_micros"), 0)::bigint AS total FROM "meter_events" WHERE ${counted}`;
  if (Number(total?.total ?? 0) + priceMicros > all) return [...personIds];
  const keys = personIds.map((id) => `person:${id}`);
  const over = await prisma.$queryRaw<{ person_key: string }[]>`
    SELECT "person_key" FROM "meter_events"
    WHERE ${counted} AND "person_key" = ANY(${keys}::text[])
    GROUP BY "person_key" HAVING SUM("cost_micros") > ${each - priceMicros}`;
  const full = new Set(over.map((row) => row.person_key));
  return personIds.filter((id) => full.has(`person:${id}`));
}

async function countedUnderLock(tx: Tx, event: MeterEventInput, price: number, now: Date): Promise<AppUseWritten> {
  // One at a time for everyone: two calls at the same moment cannot both read the same total and both pass
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('app-use:cap'))`;
  // A call id seen before is a retry: it answers as one, and is never stopped for what it already counted
  const seen = await tx.meterEvent.findUnique({ where: { eventId: event.eventId }, select: { id: true } });
  if (seen) return recordMeterEvent(event, tx);
  const stopped = await stoppedBy(tx, event.personId ?? null, price, now);
  if (stopped) return { recorded: false, conflict: false, stopped };
  return recordMeterEvent(event, tx);
}

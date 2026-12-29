import { Prisma } from '@prisma/client';
import { extraRoom } from './extra-room';
import { prisma } from '@/lib/db';
import { currentAppResolutions } from '@/lib/app-use-resolution';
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
 * A Limit that is empty stops everything that costs: nothing is assumed (0 is a pause for the same reason). An override affects only the member side.
 * Only a call with no cost on either side can skip both checks.
 */

export type AppUseWritten = RecordedEvent & { stopped?: 'month' | 'person' | 'not_set' | 'busy' };

/**
 * An App used with the person's OWN key (`exempt`) is never stopped here and is not counted toward either Limit (decision D4, from the
 * 26 Nov rule that own keys are never limited): Universe still pays the small per-use fee, so it is written to the books in full, priced
 * at the own-sign-in rate, and marked (`detail.capExempt`) so the totals below leave it out.
 */
export async function recordAppUseWithinCap(event: MeterEventInput, now: Date = new Date(), options: { exempt?: boolean } = {}): Promise<AppUseWritten> {
  const price = event.costMicros;
  const exposure = typeof event.detail?.providerExposureMicros === 'number' ? event.detail.providerExposureMicros : price;
  try {
    // A free step, one on the person's own key and one not paid by Universe are written as they are, with no check of the Limits
    if (options.exempt || price === null || exposure === null || (price <= 0 && exposure <= 0) || event.payerKind !== 'universe') return await recordMeterEvent(event);
    return await countedUnderLock(event, price, exposure, now);
  } catch (error) {
    // The lock or the books did not answer in time (or the write itself failed): the use is held back (nothing was called), never let through unchecked and never a server error
    console.error('[AppUseCap] Could not check the limits:', error instanceof Error ? error.message : 'unknown');
    return { recorded: false, conflict: false, stopped: 'busy' };
  }
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
type AppPrice = { memberMicros: number; providerExposureMicros: number };
type ComposioEstimate = { composioSteps: number; providerExposureMicros: number };

type MonthUse = { total: number; member: number };

/** What one use counts toward the limit everyone shares. */
const countedForEveryone = Prisma.sql`CASE WHEN jsonb_typeof(e.detail->'providerExposureMicros') = 'number'
                    THEN (e.detail->>'providerExposureMicros')::bigint
                    -- Earlier hosted uses kept the provider estimate alongside the member override.
                    WHEN COALESCE(e.detail->>'provider', 'composio') = 'composio'
                      AND jsonb_typeof(e.detail->'listMicros') = 'number'
                    THEN (e.detail->>'listMicros')::bigint ELSE e.cost_micros END`;

/** This month's App uses that count against the two Limits. */
function usesOfTheMonth(now: Date): Prisma.Sql {
  const month = monthOf(now);
  // The reservation date determines the month even if the release comes later.
  // A historic failed response might have been a timeout. Only a new explicit
  // release gives room back. Provider exposure survives every member release.
  return Prisma.sql`FROM meter_events e
    LEFT JOIN ${currentAppResolutions} r ON r.event_id = e.event_id
    WHERE e.pool = 'chat' AND e.kind = 'app_use' AND e.route = 'app' AND e.payer_kind = 'universe'
      AND e.occurred_at >= ${month.start} AND e.occurred_at < ${month.end}
      AND COALESCE(e.detail->>'capExempt', 'false') <> 'true'`;
}

/** Whether one more use at this price fits under both Limits right now: null when it does, else which one stops it. Reads only. */
async function stoppedBy(tx: Tx | typeof prisma, personId: string | null, amount: AppPrice | ComposioEstimate, now: Date, known?: MonthUse): Promise<'month' | 'person' | 'not_set' | null> {
  const settings = await getMeterSettings(tx);
  // Ready-made already priced an actual reservation. For a planned Composio job,
  // read the per-step member override with the ceilings, preserving a zero override.
  const exposure = amount.providerExposureMicros;
  const price = 'memberMicros' in amount ? amount.memberMicros
    : settings.appUseMicros === null ? exposure : settings.appUseMicros * amount.composioSteps;
  if ((exposure > 0 && settings.appUseCeilingMicros === null) || (price > 0 && settings.appUseMemberCeilingMicros === null)) return 'not_set';
  let use = known;
  if (!use) {
    const [row] = await tx.$queryRaw<{ total: bigint; member: bigint }[]>`
      SELECT COALESCE(SUM(${countedForEveryone}), 0)::bigint AS total,
             COALESCE(SUM(e.cost_micros) FILTER (WHERE e.person_key = ${personId ? `person:${personId}` : null}
                      AND r.action IS DISTINCT FROM 'release'), 0)::bigint AS member
      ${usesOfTheMonth(now)}`;
    use = { total: Number(row.total), member: Number(row.member) };
  }
  if (exposure > 0 && use.total + exposure > (settings.appUseCeilingMicros ?? 0)) return 'month';
  if (price > 0 && personId) {
    const short = use.member + price - (settings.appUseMemberCeilingMicros ?? 0);
    // A gift only extends the person's share. The platform ceiling above still applies.
    if (short > 0 && short > await extraRoom(tx, personId, 'apps', now)) return 'person';
  }
  return null;
}

/**
 * Whether the limit everyone shares has no room for one more use. Giving one person more changes nothing then, and must not be offered or
 * announced as if it did. "One more use" is the step it has just refused: of these people if one of them was refused, else the smallest
 * anyone was. With nobody refused it is the price per step, or any room at all when no price is saved.
 */
export async function sharedAppLimitUsedUp(db: Tx | typeof prisma = prisma, now: Date = new Date(), personIds: string[] = []): Promise<boolean> {
  const { appUseMicros } = await getMeterSettings(db);
  const [refused] = await db.$queryRaw<{ theirs: bigint | null; anyone: bigint | null }[]>`
    SELECT MIN(need_micros) FILTER (WHERE person_id = ANY(${personIds}::text[])) AS theirs, MIN(need_micros) AS anyone
    FROM usage_waits WHERE product = 'apps' AND shared AND ended_at IS NULL AND resumes_at > ${now}`;
  const need = Number(refused?.theirs ?? refused?.anyone ?? 0) || appUseMicros || 1;
  return (await stoppedBy(db, null, { memberMicros: 0, providerExposureMicros: need }, now)) === 'month';
}

/**
 * {@link sharedAppLimitUsedUp} asked for each of several people on their own, with the settings, the refused steps and the month's use
 * each read once: the ones it holds for.
 */
export async function sharedAppLimitUsedUpFor(personIds: string[], now: Date = new Date()): Promise<Set<string>> {
  const used = new Set<string>();
  if (personIds.length === 0) return used;
  const { appUseMicros, appUseCeilingMicros } = await getMeterSettings();
  if (appUseCeilingMicros === null) return used;
  const refused = await prisma.$queryRaw<{ person_id: string; need: bigint | null }[]>`
    SELECT person_id, MIN(need_micros) AS need FROM usage_waits
    WHERE product = 'apps' AND shared AND ended_at IS NULL AND resumes_at > ${now} AND need_micros IS NOT NULL GROUP BY person_id`;
  const [month] = await prisma.$queryRaw<{ total: bigint }[]>`
    SELECT COALESCE(SUM(${countedForEveryone}), 0)::bigint AS total ${usesOfTheMonth(now)}`;
  const theirs = new Map(refused.map((row) => [row.person_id, Number(row.need)]));
  const anyone = theirs.size ? Math.min(...theirs.values()) : 0;
  for (const personId of personIds) {
    const need = (theirs.get(personId) ?? anyone) || appUseMicros || 1;
    if (Number(month.total) + need > appUseCeilingMicros) used.add(personId);
  }
  return used;
}

/**
 * Whether a paid App step for this person would be let through now, so a job is not sent to an App that the spending stop would refuse
 * (the call itself still takes its room under the lock; this only reads). A free step always fits. A read that fails counts as no room.
 */
export async function appUseHasRoom(personId: string | null, estimate: number | ComposioEstimate, now: Date = new Date()): Promise<boolean> {
  if (typeof estimate === 'number' && estimate <= 0) return true;
  const amount = typeof estimate === 'number' ? { memberMicros: estimate, providerExposureMicros: estimate } : estimate;
  try {
    return (await stoppedBy(prisma, personId, amount, now)) === null;
  } catch (error) {
    console.error('[AppUseCap] Could not check the limits:', error instanceof Error ? error.message : 'unknown');
    return false;
  }
}

/**
 * The same question for several people at once, with the month's use read once. `fits` asks both Limits; `ownShareFits` only the
 * person's own share, for what raising the shared limit would do for them. A read that fails counts as no room.
 */
export async function appRoomForMany(personIds: string[], now: Date = new Date()) {
  const keys = personIds.map((id) => `person:${id}`);
  const rows = await prisma.$queryRaw<{ person: string | null; total: bigint; member: bigint }[]>`
    SELECT CASE WHEN e.person_key = ANY(${keys}::text[]) THEN e.person_key END AS person,
           COALESCE(SUM(${countedForEveryone}), 0)::bigint AS total,
           COALESCE(SUM(e.cost_micros) FILTER (WHERE r.action IS DISTINCT FROM 'release'), 0)::bigint AS member
    ${usesOfTheMonth(now)}
    GROUP BY 1`;
  const total = rows.reduce((sum, row) => sum + Number(row.total), 0);
  const members = new Map(rows.map((row) => [row.person, Number(row.member)]));
  const ask = async (personId: string, amount: AppPrice) => {
    try {
      return (await stoppedBy(prisma, personId, amount, now, { total, member: members.get(`person:${personId}`) ?? 0 })) === null;
    } catch (error) {
      console.error('[AppUseCap] Could not check the limits:', error instanceof Error ? error.message : 'unknown');
      return false;
    }
  };
  return {
    fits: (personId: string, needMicros: number) => ask(personId, { memberMicros: needMicros, providerExposureMicros: needMicros }),
    ownShareFits: (personId: string, needMicros: number) => ask(personId, { memberMicros: needMicros, providerExposureMicros: 0 }),
  };
}

async function countedUnderLock(event: MeterEventInput, price: number, exposure: number, now: Date): Promise<AppUseWritten> {
  return prisma.$transaction(async (tx) => {
    // One at a time for everyone: two calls at the same moment cannot both read the same total and both pass
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('app-use:cap'))`;
    // A call id seen before is a retry: it answers as one, and is never stopped for what it already counted
    const seen = await tx.meterEvent.findUnique({ where: { eventId: event.eventId }, select: { id: true } });
    if (seen) return recordMeterEvent(event, tx);
    const stopped = await stoppedBy(tx, event.personId ?? null, { memberMicros: price, providerExposureMicros: exposure }, now);
    if (stopped) return { recorded: false, conflict: false, stopped };
    return recordMeterEvent(event, tx);
  }, { maxWait: 10_000, timeout: 20_000 });
}

import { prisma } from '@/lib/db';
import { getMeterSettingsStrict } from '@/lib/meter';
import { envelopeIn, USUAL_CALL_ROOM_MICROS, type Envelope } from '@/lib/meter-allowance';
import { MEMBER_ALLOWANCE_LATER_KEY, METER_RANGES, missingSettings, monthOf, nextMonthStart } from '@/lib/meter-values';
import { computersArePaused } from '@/lib/capability-pause';
import { isWindingDown } from '@/lib/computer';
import { getComputerProvider } from '@/lib/computer-provider';
import { roomFor } from '@/lib/computer-values';

/**
 * "Computers and money", read only (stage 1 of the v5.1 design: money-model-v5-1.md).
 *
 * One look at the month, taken inside a single read-only snapshot of the database, so every number on the screen comes from the same
 * records: the budget in its parts, what blocks new work, the jobs that are waiting, paused or recently stopped, and a cross-check of the
 * totals against a second, separately written count. Nothing here writes, reserves, notifies or starts anything, and nothing here is read by
 * `fits()`: the admission rules are untouched, so this view can never change what a job is allowed to do.
 */

/** Jobs stopped by a limit are shown as history for this long. */
export const STOPPED_RECENTLY_DAYS = 7;

export type WorkState = 'paused' | 'winding_down' | 'not_set' | 'no_provider' | 'budget' | 'budget_too_small' | 'slots_busy' | 'open';

export interface BudgetParts {
  /** The month's budget, or null when it is not set. */
  budgetMicros: number | null;
  spentMicros: number;
  heldMicros: number;
  awaitingMicros: number;
  disksMicros: number;
  reserveMicros: number;
  /** What is left under the budget, never below 0. */
  availableMicros: number;
  /** How far over the budget the month already is (0 when it is not over). */
  shortfallMicros: number;
  /** Held + awaiting settlement + kept disks + safety reserve: the phone's one "Set aside" figure. */
  setAsideMicros: number;
  /** Everything counted against the budget: what `fits()` compares to it. */
  totalMicros: number;
  /** What people's own credit pays for (spent, held and awaiting): not counted against the budget, and part of the supplier's bill all the same. */
  paidByCreditMicros: number;
}

export interface WorkLine {
  state: WorkState;
  /** The sentence on the screen, said plainly. */
  headline: string;
  /** Why, in a second sentence, when there is more to say. */
  detail: string | null;
}

export interface JobCounts {
  /** Running now, from the job table. */
  running: number;
  /** Holding its computer while it waits for the person (status waiting): takes a slot and a held room like a running job. */
  withPerson: number;
  /** In line for a free slot or their Brick's turn: starts by itself in its turn. */
  waitingForSlot: number;
  /** In line because the monthly budget had no room. */
  waitingForBudget: number;
  /** In line because the member's own allowance was used up (they can ask for more). */
  waitingForAllowance: number;
  /** Paused by the member: only Resume continues it. */
  pausedByMember: number;
  /** Paused because the member's month or a limit they set ran out: carries on by itself under the 23 Nov rule. */
  pausedByMonthOrRule: number;
  /** Stopped in the last STOPPED_RECENTLY_DAYS days by a limit (ended by the pool, or with a pool_busy refusal) and not carried on by a Try again: stay stopped until the member asks again. */
  stoppedRecentlyByBudget: number;
  stoppedRecentlyByAllowance: number;
  stoppedRecentlyByRule: number;
  /** Slots: jobs at once for everyone and for one member (null when not set). */
  slotsAll: number | null;
  slotsMember: number | null;
}

export interface CheckRow {
  label: string;
  /** What the Orbit rule used by the admission check counts. */
  rule: string;
  /** What the second, separately written count finds on the same records. */
  recount: string;
  same: boolean;
  /** Informational rows (a different kind of count) never make the cross-check fail. */
  info?: boolean;
}

export interface ComputerMoney {
  /** The moment the snapshot was taken, ISO. */
  checkedAt: string;
  month: { start: string; resetsAt: string };
  settings: {
    allowanceMicros: number | null;
    /** When the allowance in force was recorded, and by whom ("an admin"); null when no change is recorded. */
    allowanceSetAt: string | null;
    allowanceSetBy: string | null;
    /** An allowance already scheduled for a later day, if there is one. */
    scheduled: { micros: number; from: string } | null;
    budgetMicros: number | null;
    reserveMicros: number | null;
    storageMicrosPerGbMonth: number | null;
    atOnceMember: number | null;
    atOnceAll: number | null;
    renewMinutes: number;
    missing: string[];
  };
  budget: BudgetParts;
  work: WorkLine;
  jobs: JobCounts;
  /** Computer events this month with no price known yet (a model call, or time on a machine with no rate): they count $0 in the totals and in the member's allowance today (the room held for them was closed when they ended). */
  unpricedCalls: number;
  /** Funding accounts are read in a later stage; this screen says so and does not guess. */
  funding: { read: false; note: string };
  crossCheck: { ok: boolean; rows: CheckRow[] };
  /** The range the budget can be set to (whole millionths of a dollar): shown so the screen and the server agree on one range. */
  range: { min: number; max: number };
}

const asNumber = (value: bigint | number | null | undefined): number => (value === null || value === undefined ? 0 : Number(value));

/**
 * The parts of the budget from one envelope; the parts plus the shortfall always add up to the larger of the budget and what is counted.
 *
 * Nothing in Orbit settles a meter event yet (`settleEventsThrough` has no caller), so every recorded cost sits in the envelope's "not settled" sum. "Spent" is therefore every recorded cost
 * this month, settled or not; "Awaiting settlement" is only what has no final figure: holds that lapsed without being settled or released, and paused stretches not yet in the books
 * (`unbookedPauses`, read in the same snapshot).
 */
export function budgetPartsOf(envelope: Envelope, budgetMicros: number | null, unbookedPauses = 0): BudgetParts {
  const credit = envelope.paidByCredit;
  const total = envelope.freeMicros;
  const budget = budgetMicros ?? 0;
  const waiting = envelope.lapsed.micros + unbookedPauses;
  // Each part without what credit pays for: the budget counts free use only
  const spent = envelope.committedMicros + (envelope.unsettledMicros - waiting) - credit.spentMicros;
  const held = envelope.reservedMicros - credit.heldMicros;
  const awaiting = waiting - credit.awaitingMicros;
  return {
    budgetMicros,
    spentMicros: spent,
    heldMicros: held,
    awaitingMicros: awaiting,
    disksMicros: envelope.keptStorageMicros,
    reserveMicros: envelope.reserveMicros,
    // No budget set: nothing is "available" and nothing is "over"; the screen says the budget is not set
    availableMicros: budgetMicros === null ? 0 : Math.max(0, budget - total),
    shortfallMicros: budgetMicros === null ? 0 : Math.max(0, total - budget),
    setAsideMicros: held + awaiting + envelope.keptStorageMicros + envelope.reserveMicros,
    totalMicros: total,
    paidByCreditMicros: credit.spentMicros + credit.heldMicros + credit.awaitingMicros,
  };
}

const dollars = (micros: number): string => `$${(micros / 1_000_000).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** What blocks new work right now, the problem first. Pure: the same inputs always give the same sentence. */
export function workLineOf(input: { paused: boolean; winding: boolean; missing: string[]; parts: BudgetParts; running: number; slotsAll: number | null; startRoomMicros?: number; providerReady?: boolean }): WorkLine {
  if (input.paused) return { state: 'paused', headline: 'New computer work is paused by the team.', detail: 'Jobs in line wait with their work saved. Resuming computers starts them in turn.' };
  if (input.winding) return { state: 'winding_down', headline: 'A wind-down is on: no computer takes new work.', detail: null };
  if (input.missing.length > 0 || input.parts.budgetMicros === null) {
    return { state: 'not_set', headline: 'New computer work cannot start: a setting is still empty.', detail: 'Computers open only once their controls have a number. Nothing is assumed.' };
  }
  // No computer provider is set up on this server: every start is refused as not open, whatever the budget says
  if (input.providerReady === false) {
    return { state: 'no_provider', headline: 'New computer work cannot start: no computer provider is set up here.', detail: 'Computers open only once a provider is configured on this server. This is a setup gap, not the budget.' };
  }
  const left = input.parts.availableMicros;
  // What a start really asks for: exactly the first stretch of the machine that admission reserves (a start is refused for the pool when this much does not fit); the usual size of one model call only stands in where the caller has no figure
  const needed = input.startRoomMicros ?? USUAL_CALL_ROOM_MICROS;
  if (left <= 0) {
    return {
      state: 'budget',
      headline: 'New free computer work is blocked by the monthly budget.',
      detail: `${dollars(input.parts.totalMicros)} is counted against a ${dollars(input.parts.budgetMicros)} budget. Work that people’s own credit pays for still runs. Topping up an account does not clear this; raising the budget does.`,
    };
  }
  if (left < needed) {
    return {
      state: 'budget_too_small',
      headline: 'The monthly budget cannot cover the next step.',
      detail: `${dollars(left)} is left, and the next start needs about ${dollars(needed)}. This is our limit, not an empty account. Work that people’s own credit pays for still runs.`,
    };
  }
  if (input.slotsAll !== null && input.running >= input.slotsAll) {
    return { state: 'slots_busy', headline: 'Every computer slot is busy.', detail: `${input.running} of ${input.slotsAll} slots are held; waiting jobs start in turn as slots free up.` };
  }
  return { state: 'open', headline: 'New computer work can start now.', detail: `${dollars(left)} is available under this month's budget, enough for Bricks that already have a computer. A Brick without one also needs room for its disk for a month.` };
}

interface Recount {
  committed: number;
  unsettledEvents: number;
  unknown: number;
  live: number;
  lapsed: number;
  running: number;
  unbookedPauses: number;
}

/** The raw SQL recount: written separately from the Prisma aggregates the admission check uses, so a disagreement between them shows. */
async function recount(tx: Pick<typeof prisma, '$queryRaw'>, now: Date): Promise<Recount> {
  const month = monthOf(now);
  const events = await tx.$queryRaw<{ committed: bigint; unsettled: bigint; unknown: bigint }[]>`
    SELECT COALESCE(SUM(cost_micros) FILTER (WHERE settled_at IS NOT NULL), 0)::bigint AS committed,
           COALESCE(SUM(cost_micros) FILTER (WHERE settled_at IS NULL), 0)::bigint AS unsettled,
           COUNT(*) FILTER (WHERE cost_micros IS NULL)::bigint AS unknown
    FROM meter_events
    WHERE pool = 'computer' AND payer_kind = 'universe' AND occurred_at >= ${month.start} AND occurred_at < ${month.end}`;
  const holds = await tx.$queryRaw<{ live: bigint; lapsed: bigint; running: bigint }[]>`
    SELECT COALESCE(SUM(amount_micros) FILTER (WHERE expires_at > ${now}), 0)::bigint AS live,
           COALESCE(SUM(amount_micros) FILTER (WHERE expires_at <= ${now}), 0)::bigint AS lapsed,
           COUNT(*) FILTER (WHERE expires_at > ${now} AND reservation_key NOT LIKE 'computer:call:%' AND reservation_key NOT LIKE 'computer:diskroom:%')::bigint AS running
    FROM meter_reservations
    WHERE state = 'held' AND (expires_at > ${now} OR created_at >= ${month.start})`;
  const pauses = await tx.$queryRaw<{ micros: bigint }[]>`
    SELECT COALESCE(SUM(r.settled_micros), 0)::bigint AS micros
    FROM computer_job_pauses p JOIN meter_reservations r ON r.reservation_key = p.room_key
    WHERE p.booked_at IS NULL AND r.state = 'settled' AND p.at >= ${month.start} AND p.at < ${month.end}
      AND NOT EXISTS (SELECT 1 FROM meter_events e WHERE e.event_id = 'computer:' || p.job_id || ':time:' || p.n)`;
  return {
    committed: asNumber(events[0]?.committed),
    unsettledEvents: asNumber(events[0]?.unsettled),
    unknown: asNumber(events[0]?.unknown),
    live: asNumber(holds[0]?.live),
    lapsed: asNumber(holds[0]?.lapsed),
    running: asNumber(holds[0]?.running),
    unbookedPauses: asNumber(pauses[0]?.micros),
  };
}

const moneyRow = (label: string, rule: number, again: number): CheckRow => ({ label, rule: dollars(rule), recount: dollars(again), same: rule === again });

/** The whole read, in one read-only snapshot. Throws when the settings cannot be read: a money screen never shows empty settings as zeros. */
export async function readComputerMoney(now: Date = new Date()): Promise<ComputerMoney> {
  const snapshot = await prisma.$transaction(
    async (tx) => {
      // The database itself refuses any write made in this look, so "read only" does not rest on this file being careful
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const settings = await getMeterSettingsStrict(tx);
      // The team's own blockers are read in the same snapshot; a read that fails fails the whole look (a 500), never a green line
      const paused = await computersArePaused(tx);
      const winding = await isWindingDown(tx);
      const envelope = await envelopeIn(tx, now, settings);
      const again = await recount(tx, now);
      const saved = await tx.appSetting.findUnique({ where: { key: 'meter' }, select: { value: true } });
      const lastChange = await tx.meterAllowanceChange.findFirst({ where: { effectiveFrom: { lte: now } }, orderBy: { effectiveFrom: 'desc' } });
      const queue = await tx.computerJob.groupBy({ by: ['status', 'queuedFor', 'pausedWhy'], where: { status: { in: ['queued', 'running', 'waiting'] } }, _count: { _all: true } });
      // A job that was tried again is one logical job: only the newest of a chain is counted, so a Try again never shows twice
      const since = new Date(now.getTime() - STOPPED_RECENTLY_DAYS * 24 * 60 * 60 * 1000);
      // A job whose model calls the budget refused mid-run (503 pool_busy) is ended by the runner as failed with no limit named, so a limit is counted by what really happened: ended by the pool at a renewal,
      // or had a pool_busy refusal in the window. Distinct jobs, and a job that was tried again is counted through its newest copy only.
      const ended = { status: { in: ['stopped', 'failed'] }, endedAt: { gte: since }, continuedBy: { is: null } };
      // A refusal counts only when the runner ended the job (no reason named, or 'error'): a job the person stopped or a limit ended keeps its own final reason
      const refusedByPool = { endedBy: { in: ['error'] }, faults: { some: { reason: 'pool_busy', at: { gte: since } } } };
      const refusedAndUnnamed = { endedBy: null, faults: { some: { reason: 'pool_busy', at: { gte: since } } } };
      const [stoppedByBudget, stoppedByAllowance, stoppedByRule] = await Promise.all([
        tx.computerJob.count({ where: { ...ended, OR: [{ endedBy: 'pool' }, refusedByPool, refusedAndUnnamed] } }),
        tx.computerJob.count({ where: { ...ended, endedBy: 'allowance' } }),
        tx.computerJob.count({ where: { ...ended, endedBy: 'rule' } }),
      ]);
      const stopped = { budget: stoppedByBudget, allowance: stoppedByAllowance, rule: stoppedByRule };
      return { settings, envelope, again, saved: saved?.value ?? null, lastChange, queue, stopped, paused, winding };
    },
    { isolationLevel: 'RepeatableRead', maxWait: 5_000, timeout: 20_000 },
  );

  const { settings, envelope, again, saved, lastChange, queue, stopped, paused, winding } = snapshot;
  const provider = getComputerProvider();
  const missing = missingSettings(settings) as string[];
  const parts = budgetPartsOf(envelope, settings.poolCeilingMicros, again.unbookedPauses);

  const count = (match: (row: { status: string; queuedFor: string | null; pausedWhy: string | null }) => boolean): number => queue.filter(match).reduce((sum, row) => sum + row._count._all, 0);
  const waiting = (row: { status: string; queuedFor: string | null }) => row.status === 'queued' && row.queuedFor !== 'paused';
  const jobs: JobCounts = {
    running: count((row) => row.status === 'running'),
    withPerson: count((row) => row.status === 'waiting'),
    waitingForSlot: count((row) => waiting(row) && (row.queuedFor === 'busy' || row.queuedFor === 'turn' || row.queuedFor === null)),
    waitingForBudget: count((row) => waiting(row) && row.queuedFor === 'pool'),
    waitingForAllowance: count((row) => waiting(row) && row.queuedFor === 'allowance'),
    pausedByMember: count((row) => row.status === 'queued' && row.queuedFor === 'paused' && row.pausedWhy === 'person'),
    pausedByMonthOrRule: count((row) => row.status === 'queued' && row.queuedFor === 'paused' && (row.pausedWhy === 'allowance' || row.pausedWhy === 'rule')),
    stoppedRecentlyByBudget: stopped.budget,
    stoppedRecentlyByAllowance: stopped.allowance,
    stoppedRecentlyByRule: stopped.rule,
    slotsAll: settings.atOnceAll,
    slotsMember: settings.atOnceMember,
  };

  const savedRecord = saved && typeof saved === 'object' && !Array.isArray(saved) ? (saved as Record<string, unknown>) : {};
  const later = savedRecord[MEMBER_ALLOWANCE_LATER_KEY] as { micros?: unknown; from?: unknown } | undefined;
  const scheduled =
    later && typeof later.micros === 'number' && typeof later.from === 'string' && new Date(later.from).getTime() > now.getTime() ? { micros: later.micros, from: new Date(later.from).toISOString() } : null;

  // The cross-check: the admission rule's own parts against a separate count of the same records
  const sumOfParts = parts.spentMicros + parts.heldMicros + parts.awaitingMicros + parts.disksMicros + parts.reserveMicros;
  const leftByRule = Math.max(0, (settings.poolCeilingMicros ?? 0) - envelope.freeMicros);
  const rows: CheckRow[] = [
    moneyRow('Spent this month (every recorded cost)', parts.spentMicros + envelope.paidByCredit.spentMicros, again.committed + again.unsettledEvents),
    moneyRow('Awaiting settlement (lapsed holds and paused stretches not yet booked)', parts.awaitingMicros + envelope.paidByCredit.awaitingMicros, again.lapsed + again.unbookedPauses),
    moneyRow('Held for active work', envelope.reservedMicros, again.live),
    { label: 'The parts add up to what the admission rule counts', rule: dollars(envelope.freeMicros), recount: dollars(sumOfParts), same: envelope.freeMicros === sumOfParts },
    { label: 'Available matches the admission rule', rule: dollars(leftByRule), recount: dollars(parts.availableMicros), same: leftByRule === parts.availableMicros },
    { label: 'Computer events with no price yet', rule: String(envelope.unknownEvents), recount: String(again.unknown), same: envelope.unknownEvents === again.unknown },
    { label: 'Jobs holding a computer: held rooms against the job table, running plus waiting for the person (a different kind of count, shown for information)', rule: String(again.running), recount: String(jobs.running + jobs.withPerson), same: again.running === jobs.running + jobs.withPerson, info: true },
  ];

  return {
    checkedAt: now.toISOString(),
    month: { start: monthOf(now).start.toISOString(), resetsAt: nextMonthStart(now).toISOString() },
    settings: {
      allowanceMicros: settings.memberAllowanceMicros,
      allowanceSetAt: lastChange ? lastChange.createdAt.toISOString() : null,
      allowanceSetBy: lastChange?.createdById ? 'an admin' : null,
      scheduled,
      budgetMicros: settings.poolCeilingMicros,
      reserveMicros: settings.reserveMicros,
      storageMicrosPerGbMonth: settings.storageMicrosPerGbMonth,
      atOnceMember: settings.atOnceMember,
      atOnceAll: settings.atOnceAll,
      renewMinutes: settings.renewMinutes,
      missing,
    },
    budget: parts,
    // Slots as admission counts them: a waiting job can hold a live reservation too, so the job table's running count is only informational
    work: workLineOf({ paused, winding, missing, parts, running: envelope.jobsRunning, slotsAll: jobs.slotsAll, startRoomMicros: roomFor(settings.renewMinutes, provider?.microsPerMinute() ?? null), providerReady: provider !== null }),
    jobs,
    unpricedCalls: envelope.unknownEvents,
    funding: { read: false, note: 'Account balances are not read on this screen yet. Nothing here depends on them.' },
    crossCheck: { ok: rows.filter((row) => !row.info).every((row) => row.same), rows },
    range: { min: METER_RANGES.poolCeilingMicros.min, max: METER_RANGES.poolCeilingMicros.max },
  };
}

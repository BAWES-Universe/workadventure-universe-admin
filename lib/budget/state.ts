import { Prisma } from '@prisma/client';
import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { getMeterSettingsStrict } from '@/lib/meter';
import { INSTANT_ROUTE, sureOf, type Sure } from '@/lib/meter-costs';
import { monthOf, type MeterSettings } from '@/lib/meter-values';
import { getAppLimitPace, getAppUseReport } from '@/lib/app-use-report';
import { hasOwnVersions } from '@/lib/app-routes/own-versions';
import { USUAL_CALL_ROOM_MICROS, envelopeIn, storageMonthMicros } from '@/lib/meter-allowance';
import { PLATFORM_ACCOUNT_ID, monthKeyOf, rolloutThisMonth } from '@/lib/credit-funding';
import { servedVoiceLimits } from '@/lib/voice-limits';
import { TOP_UP_URLS, accountOf, readBalance, servicesInUse, type FetchLike, type Service, type Source } from './providers';
import { DAY_MS, MIN_FORECAST_DAYS, PACE_DAYS, noOutlook, outlookOf, paceOfReadings, paceOfUse, shareReached, type ItemId, type Outlook, type ShareItem, type ShareStep, type Unit, type WarningFacts } from './values';

/**
 * The figures behind the Budget page and its warnings: what each paid service has left, how close our own shared limits are, and what
 * this month (UTC) has cost. The page and the scheduled check read the same figures from here, so they never disagree.
 */

/** A balance is read again once its last reading is this old, by the scheduled check or by someone opening the page. */
export const READ_EVERY_MS = 55 * 60 * 1000;
/** A reading older than this is no longer what is there: it is read about once an hour. */
export const STALE_MS = 3 * 60 * 60 * 1000;
/** Readings are kept this long: the pace only ever looks back a week. */
export const READINGS_KEPT_DAYS = 35;

export interface ServiceRow {
  item: ItemId;
  state: 'read' | 'unknown' | 'needs_key' | 'after_use' | 'counted';
  unit: Unit | null;
  remaining: number | null;
  percentLeft: number | null;
  renewsAt: string | null;
  checkedAt: string | null;
  outlook: Outlook;
  /** The service is refusing work while money is left: its billing needs sorting. */
  blocked?: boolean;
  /** Which one, when there is more than one row of the same job. */
  nth?: number;
  /** Our own count, for a service that shares no balance. Null when nothing could be priced. */
  ourMicros: number | null;
  topUpUrl: string | null;
}

export interface LimitRow {
  item: 'limit_computers' | 'limit_apps' | 'limit_speech';
  /** Millionths of a dollar, or seconds of speech. */
  used: number;
  /** What the limit counts against itself (computers: spent, held, kept disks and reserve). */
  counted: number;
  ceiling: number | null;
  outlook: Outlook;
  runsOutAt: string | null;
  /** What is left as the warning sees it: room a running job only holds is not counted as gone. */
  room?: number | null;
}

export type AreaKey = 'chat' | 'computers' | 'apps' | 'instant' | 'speech' | 'files' | 'checks';

export interface AreaRow {
  key: AreaKey;
  /** Null when nothing in it could be priced: unknown, which is not nothing. */
  micros: number | null;
  sure: Sure;
  /** Events with no price, left out of the figure. */
  unpriced: number;
}

export interface MonthState {
  start: string;
  end: string;
  /** Null when nothing used could be priced: unknown, which is not nothing. */
  spentMicros: number | null;
  /** Likely total by the end of the month; null while there is too little history to say. */
  forecastMicros: number | null;
  /** Some recent use has no price, so the likely total is the least it will be. */
  forecastPartial?: boolean;
  /** Something in the total was worked out rather than given. */
  estimated: boolean;
  /** Something could not be priced and is not in the total. */
  incomplete: boolean;
  areas: AreaRow[];
}

export interface BudgetState {
  services: ServiceRow[];
  limits: LimitRow[];
  month: MonthState;
  computers: { heldMicros: number; setAsideMicros: number };
  speechSeconds: { used: number; ceiling: number | null };
  /** The shared monthly limits and how far into each this month is. Null when they could not be read. */
  shares: ShareRow[] | null;
  /** Which account each balance that was just read belongs to, as an opaque mark. For the warnings only: it is in no report. */
  accounts?: Partial<Record<ItemId, string>>;
  settings: MeterSettings;
}

/** One limit everyone shares, this month. `percent` and `reached` are 100 once there is no room for one more use. */
export interface ShareRow {
  item: ShareItem;
  used: number;
  ceiling: number;
  measure: 'usd' | 'seconds';
  percent: number;
  reached: ShareStep | 0;
  /** Some use this month has no price, so `used` is the least it can be. */
  atLeast?: boolean;
  /** Set on the funding account itself, so Limits shows it and cannot change it. */
  locked?: boolean;
}

/** Too little left for a call of the usual size: the same test that turns new computer work away. */
const computersOut = (envelope: { totalMicros: number; reservedMicros: number }, ceiling: number) => envelope.totalMicros - envelope.reservedMicros + USUAL_CALL_ROOM_MICROS > ceiling;
/** No room for one more spoken reply. */
const speechOut = (usedSeconds: number, replySeconds: number, ceiling: number) => usedSeconds + replySeconds > ceiling;

function shareRow(item: ShareItem, measure: ShareRow['measure'], used: number, ceiling: number | null, out: boolean, atLeast = false): ShareRow[] {
  // No number yet, or 0 on purpose: nothing to be a share of
  if (!ceiling) return [];
  const reached = shareReached(used, ceiling, out || used >= ceiling);
  return [{ item, used, ceiling, measure, percent: reached === 100 ? 100 : Math.max(0, Math.floor((used * 100) / ceiling)), reached, ...(atLeast ? { atLeast } : {}) }];
}

/**
 * The most that any one grant left out this month, for want of budget, would have given: with less than this left, someone due credit still
 * cannot have it. A shared pool counts its whole amount, as giving it takes all of it.
 */
async function largestLeftOut(now: Date): Promise<number> {
  const skips = await prisma.creditIssueSkip.findMany({ where: { monthKey: monthKeyOf(now), reason: 'over_budget' }, distinct: ['programId'], select: { programId: true } });
  if (!skips.length) return 0;
  // Only a grant still being given: nobody is due one whose claim period has ended (the same test `rolloutThisMonth` makes)
  const giving = { claimStartsAt: { lte: now }, OR: [{ claimEndsAt: null }, { claimEndsAt: { gt: now } }] };
  // A version a later one will replace still gives until the replacement starts, as in `currentRules`
  const inForce = { OR: [{ state: 'current' }, { state: 'superseded', supersededAt: { gt: now } }] };
  const rules = await prisma.grantRule.findMany({ where: { fundingAccountId: PLATFORM_ACCOUNT_ID, programId: { in: skips.map((skip) => skip.programId) }, program: { status: 'active' }, AND: [inForce, giving] }, select: { amount: true } });
  return Math.max(0, ...rules.map((rule) => Number(rule.amount ?? 0)));
}

/**
 * How far into each shared monthly limit this month is: what the 50%, 75% and 100% warnings are read from, and what a page showing
 * "% used" should read, so the two never disagree. Computers count what is spent, kept and set aside, not the room a running job holds
 * for the moment. Gifts and extra is the credit given out against the budget for it, and counts as full while what is left is less than a
 * grant someone was due this month and did not get.
 */
export async function sharedLimits(now: Date = new Date()): Promise<ShareRow[]> {
  const settings = await getMeterSettingsStrict();
  const month = monthOf(now);
  const [envelope, apps, voice, rollout, leftOut, appPace, unpricedComputer] = await Promise.all([
    envelopeIn(prisma, now, settings),
    getAppUseReport(now),
    servedVoiceLimits(),
    rolloutThisMonth(now),
    largestLeftOut(now),
    getAppLimitPace(month.start, now),
    prisma.meterEvent.count({ where: { pool: 'computer', payerKind: 'universe', costMicros: null, kind: { not: 'stored_bytes' }, occurredAt: { gte: month.start, lt: month.end } } }),
  ]);
  const computers = settings.poolCeilingMicros;
  const speech = settings.speechCeilingSeconds;
  // The platform account's own budget, when it has one, is the one giving goes by
  const gifts = rollout.accountBudgetMicros ?? settings.rolloutBudgetMicros;
  const giftsOut = gifts !== null && gifts - rollout.issuedMicros < leftOut;
  return [
    ...shareRow('share_computers', 'usd', Math.max(0, envelope.totalMicros - envelope.reservedMicros), computers, computers !== null && computersOut(envelope, computers), unpricedComputer > 0),
    ...shareRow('share_apps', 'usd', apps.everyone.usedMicros, apps.everyone.limitMicros, apps.everyone.atLimit, appPace.unpriced > 0),
    ...shareRow('share_speech', 'seconds', apps.speech.usedSeconds, speech, speech !== null && speechOut(apps.speech.usedSeconds, voice.limits.replySeconds, speech)),
    ...shareRow('share_gifts', 'usd', rollout.issuedMicros, gifts, giftsOut).map((row) => (rollout.accountBudgetMicros === null ? row : { ...row, locked: true })),
  ];
}

type Reading = { readAt: Date; ok: boolean; unit: string | null; remaining: bigint | null; capacity: bigint | null; renewsAt: Date | null; refills: boolean; blocked: boolean };

/** The account a service reads, or null when its key cannot be opened: then there is nothing current to show for it. */
function readableAccount(service: Service): string | null {
  try {
    return service.key ? accountOf(service) : null;
  } catch (error) {
    console.error(`[Budget] The ${service.source} key could not be opened:`, error instanceof Error ? error.name : 'unknown');
    return null;
  }
}

/** Reads what is due and keeps the reading with its time. */
export async function takeReadings(services: Service[], now: Date, fetchImpl?: FetchLike, force: Source | null = null): Promise<void> {
  const due = new Map<string, { service: Service; account: string }>();
  for (const service of services) {
    if (service.kind !== 'balance' || !service.source) continue;
    const account = readableAccount(service);
    if (account) due.set(`${service.source}:${account}`, { service, account });
  }
  await Promise.all(
    [...due.values()].map(async ({ service, account }) => {
      const source = service.source as Source;
      try {
        const last = await prisma.budgetReading.findFirst({ where: { source, account }, orderBy: { readAt: 'desc' }, select: { readAt: true } });
        if (force !== source && last && now.getTime() - last.readAt.getTime() < READ_EVERY_MS) return;
        const balance = await readBalance(source, service.base, (service.key as () => string)(), fetchImpl);
        await prisma.budgetReading.create({
          data: balance.ok
            ? { source, account, readAt: now, ok: true, unit: balance.unit, remaining: balance.remaining === null ? null : BigInt(balance.remaining), capacity: balance.capacity === null ? null : BigInt(balance.capacity), renewsAt: balance.renewsAt, refills: balance.refills, blocked: balance.blocked }
            : { source, account, readAt: now, ok: false },
        });
        await prisma.budgetReading.deleteMany({ where: { source, readAt: { lt: new Date(now.getTime() - READINGS_KEPT_DAYS * DAY_MS) } } });
      } catch (error) {
        console.error(`[Budget] The ${source} reading could not be taken:`, error instanceof Error ? error.name : 'unknown');
      }
    }),
  );
}

async function serviceRow(service: Service, now: Date, appsMicros: number | null): Promise<ServiceRow> {
  const blank = { item: service.item, nth: service.nth, unit: null, remaining: null, percentLeft: null, renewsAt: null, checkedAt: null, ourMicros: null, topUpUrl: service.source ? TOP_UP_URLS[service.source] : null };
  if (service.kind === 'after_use') return { ...blank, state: 'after_use', outlook: noOutlook('refills') };
  if (service.kind === 'counted') return { ...blank, state: 'counted', ourMicros: appsMicros, outlook: noOutlook('unknown') };
  if (service.kind === 'needs_key') return { ...blank, state: 'needs_key', outlook: noOutlook('not_set') };
  const account = service.kind === 'balance' && service.source ? readableAccount(service) : null;
  if (!account) return { ...blank, state: 'unknown', outlook: noOutlook('unknown') };
  const rows: Reading[] = await prisma.budgetReading.findMany({ where: { source: service.source as Source, account, readAt: { gte: new Date(now.getTime() - (PACE_DAYS + 1) * DAY_MS) } }, orderBy: { readAt: 'asc' } });
  const latest = rows[rows.length - 1];
  const unread = () => ({ ...blank, state: 'unknown' as const, checkedAt: latest?.readAt.toISOString() ?? null, outlook: noOutlook('unknown') });
  // The last try failed, or nothing has been read for hours: what was read before is not what is there now
  if (!latest?.ok || now.getTime() - latest.readAt.getTime() > STALE_MS) return unread();
  if (latest.remaining === null && !latest.blocked) {
    return latest.refills ? { ...blank, state: 'after_use', checkedAt: latest.readAt.toISOString(), outlook: noOutlook('refills') } : unread();
  }
  const remaining = latest.remaining === null ? null : Number(latest.remaining);
  const capacity = latest.capacity === null ? null : Number(latest.capacity);
  const history = rows.flatMap((row) => (row.ok && row.remaining !== null && row.unit === latest.unit ? [{ at: row.readAt, remaining: Number(row.remaining) }] : []));
  const outlook: Outlook =
    latest.blocked || remaining === null
      ? { days: 0, out: true, why: null, lasts: null }
      : latest.refills
        ? noOutlook('refills')
        : outlookOf({ remaining, pace: paceOfReadings(history, now), now, resetsAt: latest.renewsAt, resetKind: 'renews' });
  return {
    ...blank,
    state: 'read',
    unit: latest.unit as Unit,
    remaining,
    // With nothing left it is simply used up; "stopped" is for money that is there and refused
    blocked: latest.blocked && (remaining === null || remaining > 0),
    percentLeft: capacity && remaining !== null ? Math.floor((remaining / capacity) * 100) : null,
    renewsAt: latest.renewsAt?.toISOString() ?? null,
    checkedAt: latest.readAt.toISOString(),
    outlook,
  };
}

type Group = { area: AreaKey; ours: bigint; measured: number; estimated: number; unpriced: number };

const num = (value: bigint | number | null | undefined) => Number(value ?? 0);

/** Which area each line of the books belongs to. Kept disks are a level, not a sum, so they are read apart. */
const AREA = Prisma.sql`CASE
  WHEN kind = 'app_use' AND COALESCE(route, '') = ${INSTANT_ROUTE} THEN 'instant'
  WHEN kind = 'app_use' THEN 'apps'
  WHEN kind = 'speech' THEN 'speech'
  WHEN pool = 'computer' THEN 'computers'
  ELSE 'chat' END`;

type Pace = { used: number; unpriced: number; firstAt: Date | null };

/** A voice check's line carries no price because its cost is kept with the other automatic checks' (`decision_month`), and added from there. */
const PRICE_NOT_ELSEWHERE = Prisma.sql`COALESCE(route, '') <> 'voice-check'`;

/** What the automatic checks (voice and community pages) have cost in the month of `now`, counted at the most until the charge is known. */
async function checksSpent(now: Date): Promise<number> {
  const rows = await prisma.$queryRaw<{ spent: bigint }[]>`SELECT committed_micros AS spent FROM decision_month WHERE period = ${now.toISOString().slice(0, 7)}`;
  return rows.reduce((sum, row) => sum + Number(row.spent), 0);
}

async function monthState(now: Date, settings: MeterSettings): Promise<{ month: MonthState; paceByArea: Map<AreaKey, Pace> }> {
  const month = monthOf(now);
  const since = new Date(now.getTime() - PACE_DAYS * DAY_MS);
  const [groups, recent, firsts, guests, guestRecent, guestFirst, kept, checks] = await Promise.all([
    prisma.$queryRaw<Group[]>(Prisma.sql`
      SELECT ${AREA} AS area,
        COALESCE(SUM(cost_micros), 0)::bigint AS ours,
        (COUNT(*) FILTER (WHERE basis = 'measured' AND cost_micros IS NOT NULL))::int AS measured,
        (COUNT(*) FILTER (WHERE basis = 'estimated' AND cost_micros IS NOT NULL))::int AS estimated,
        (COUNT(*) FILTER (WHERE cost_micros IS NULL AND ${PRICE_NOT_ELSEWHERE}))::int AS unpriced
      FROM meter_events
      WHERE payer_kind = 'universe' AND kind <> 'stored_bytes' AND occurred_at >= ${month.start} AND occurred_at < ${month.end}
      GROUP BY 1`),
    prisma.$queryRaw<{ area: AreaKey; used: bigint; unpriced: number }[]>(Prisma.sql`
      SELECT ${AREA} AS area, COALESCE(SUM(cost_micros), 0)::bigint AS used, (COUNT(*) FILTER (WHERE cost_micros IS NULL AND ${PRICE_NOT_ELSEWHERE}))::int AS unpriced
      FROM meter_events WHERE payer_kind = 'universe' AND kind <> 'stored_bytes' AND occurred_at >= ${since} AND occurred_at <= ${now}
      GROUP BY 1`),
    prisma.$queryRaw<{ area: AreaKey; first: Date }[]>(Prisma.sql`
      SELECT ${AREA} AS area, MIN(occurred_at) AS first FROM meter_events WHERE payer_kind = 'universe' AND kind <> 'stored_bytes' GROUP BY 1`),
    prisma.$queryRaw<{ cost: bigint; priced: number; unpriced: number }[]>(Prisma.sql`
      SELECT COALESCE(SUM(cost_micros), 0)::bigint AS cost, COUNT(cost_micros)::int AS priced, (COUNT(*) FILTER (WHERE cost_micros IS NULL))::int AS unpriced
      FROM guest_brick_replies WHERE failed = false AND created_at >= ${month.start} AND created_at < ${month.end}`),
    prisma.$queryRaw<{ cost: bigint; unpriced: number }[]>(Prisma.sql`
      SELECT COALESCE(SUM(cost_micros), 0)::bigint AS cost, (COUNT(*) FILTER (WHERE cost_micros IS NULL))::int AS unpriced
      FROM guest_brick_replies WHERE failed = false AND created_at >= ${since} AND created_at <= ${now}`),
    prisma.$queryRaw<{ first: Date | null }[]>(Prisma.sql`SELECT MIN(created_at) AS first FROM guest_brick_replies WHERE failed = false`),
    // A disk is a level: the newest size recorded for each Brick
    prisma.$queryRaw<{ bytes: bigint | null }[]>(Prisma.sql`
      SELECT COALESCE(SUM(latest.quantity), 0)::bigint AS bytes FROM (
        SELECT DISTINCT ON (bot_id) quantity FROM meter_events
        WHERE kind = 'stored_bytes' AND payer_kind = 'universe' AND bot_id IS NOT NULL
        ORDER BY bot_id, occurred_at DESC, recorded_at DESC
      ) latest`),
    checksSpent(now),
  ]);
  const byArea = new Map(groups.map((group) => [group.area, group]));
  const bytes = kept[0]?.bytes ?? BigInt(0);
  const perGb = settings.storageMicrosPerGbMonth;
  const guestMicros = num(guests[0]?.cost);
  const areas: AreaRow[] = (['chat', 'computers', 'apps', 'instant', 'speech'] as const).map((key) => {
    const group = byArea.get(key);
    const measured = group?.measured ?? 0;
    const estimated = (group?.estimated ?? 0) + (key === 'chat' ? guests[0]?.priced ?? 0 : 0);
    const unpriced = (group?.unpriced ?? 0) + (key === 'chat' ? guests[0]?.unpriced ?? 0 : 0);
    const extra = key === 'chat' ? guestMicros : 0;
    const known = measured + estimated > 0;
    // Nothing at all is a true zero; only unpriced lines are unknown
    const micros = known || unpriced === 0 ? num(group?.ours) + extra : null;
    const sure: Sure = measured + estimated + unpriced === 0 ? 'Measured' : sureOf({ measured, estimated, unpriced, others: 0 });
    return { key, micros, sure, unpriced };
  });
  areas.push(
    perGb === null
      ? { key: 'files', micros: bytes === BigInt(0) ? 0 : null, sure: bytes === BigInt(0) ? 'Measured' : 'Unknown', unpriced: 0 }
      : { key: 'files', micros: storageMonthMicros(bytes, settings), sure: 'Estimated', unpriced: 0 },
  );

  // A row of their own, only once they have cost something
  if (checks > 0) areas.push({ key: 'checks', micros: checks, sure: 'Estimated', unpriced: 0 });

  const paceByArea = new Map<AreaKey, Pace>();
  for (const key of ['chat', 'computers', 'apps', 'instant', 'speech'] as const) {
    const group = recent.find((row) => row.area === key);
    let used = num(group?.used);
    let unpriced = group?.unpriced ?? 0;
    let firstAt = firsts.find((row) => row.area === key)?.first ?? null;
    if (key === 'chat') {
      used += num(guestRecent[0]?.cost);
      unpriced += guestRecent[0]?.unpriced ?? 0;
      const guest = guestFirst[0]?.first ?? null;
      if (guest && (!firstAt || guest < firstAt)) firstAt = guest;
    }
    // Speech is stopped on seconds, not money, and has no price of its own to miss here
    paceByArea.set(key, { used, unpriced, firstAt });
  }

  const known = areas.reduce((sum, area) => sum + (area.micros ?? 0), 0);
  const incomplete = areas.some((area) => area.micros === null || area.unpriced > 0);
  const spentMicros = incomplete && known === 0 ? null : known;
  // The pace of everything that adds up; kept files are already in the month's figure whole
  const firstEver = [...paceByArea.values()].reduce<Date | null>((first, area) => (area.firstAt && (!first || area.firstAt < first) ? area.firstAt : first), null);
  const pace = paceOfUse([...paceByArea.values()].reduce((sum, area) => sum + area.used, 0), firstEver, now, MIN_FORECAST_DAYS);
  // The checks keep one sum for the month and no days, so their pace is the month's own average, once there are days enough to average
  const daysIn = (now.getTime() - month.start.getTime()) / DAY_MS;
  const checksPace = checks > 0 && daysIn >= MIN_FORECAST_DAYS ? checks / daysIn : 0;
  // With no other use at all, the checks alone say where the month ends
  const usePace = pace ?? (firstEver === null && checksPace ? 0 : null);
  const forecastMicros = usePace === null || spentMicros === null ? null : Math.round(spentMicros + (usePace + checksPace) * ((month.end.getTime() - now.getTime()) / DAY_MS));
  return {
    month: {
      start: month.start.toISOString(),
      end: month.end.toISOString(),
      spentMicros,
      forecastMicros,
      forecastPartial: incomplete || [...paceByArea.values()].some((area) => area.unpriced > 0) || (checks > 0 && !checksPace),
      estimated: areas.some((area) => area.sure === 'Estimated' && (area.micros ?? 0) > 0),
      incomplete,
      areas,
    },
    paceByArea,
  };
}

/** App steps cost nothing, and no App runs on a version of our own with a price of its own. */
const appsFree = (settings: MeterSettings) => settings.appUseMicros === 0 && !hasOwnVersions();

function limitRow(item: LimitRow['item'], input: { used: number; counted: number; held?: number; ceiling: number | null; pace: number | null; unpriced?: boolean; now: Date; out?: boolean; free?: boolean }): LimitRow {
  const { ceiling, now } = input;
  const base = { item, used: input.used, counted: input.counted, ceiling, runsOutAt: null as string | null };
  // A saved zero price bypasses the cap, even when paid steps already reached this month's limit.
  if (input.free) return { ...base, outlook: noOutlook('free') };
  if (ceiling === null) return { ...base, outlook: noOutlook('not_set') };
  // 0 is a super admin's own choice to stop it, not something running out
  if (ceiling === 0) return { ...base, outlook: noOutlook('paused') };
  const room = input.out ? 0 : ceiling - (input.counted - (input.held ?? 0));
  const worked = outlookOf({ remaining: room, pace: input.pace, now, resetsAt: monthOf(now).end, resetKind: 'resets' });
  // Use with no price is not counted in the pace, so the days worked out are the most there can be: still worth warning on, but never
  // "nothing used" or "on pace to last the month"
  const outlook = !input.unpriced || worked.out ? worked : worked.days !== null && !worked.lasts ? { ...worked, atMost: true } : noOutlook('unpriced');
  const runsOutAt = outlook.days !== null && !outlook.out && !outlook.lasts ? runsOutOn(outlook.days, now) : null;
  return { ...base, outlook, runsOutAt, room };
}

export async function readBudgetState(options: { now?: Date; fetchImpl?: FetchLike; env?: NodeJS.ProcessEnv; services?: Service[] } = {}): Promise<BudgetState> {
  const now = options.now ?? new Date();
  const services = options.services ?? (await servicesInUse(options.env));
  await takeReadings(services, now, options.fetchImpl);
  // A money page never shows unreadable settings as limits that were never set
  const settings = await getMeterSettingsStrict();
  const since = new Date(now.getTime() - PACE_DAYS * DAY_MS);
  const [{ month, paceByArea }, envelope, apps, speechFirst, speechRecent, appPace, voice] = await Promise.all([
    monthState(now, settings),
    envelopeIn(prisma, now, settings),
    getAppUseReport(now),
    prisma.meterEvent.findFirst({ where: { kind: 'speech', payerKind: 'universe' }, orderBy: { occurredAt: 'asc' }, select: { occurredAt: true } }),
    prisma.meterEvent.aggregate({ where: { kind: 'speech', payerKind: 'universe', occurredAt: { gte: since, lte: now } }, _sum: { quantity: true } }),
    getAppLimitPace(since, now),
    servedVoiceLimits(),
  ]);
  const appsArea = month.areas.filter((area) => area.key === 'apps' || area.key === 'instant');
  const appsMicros = appsArea.some((area) => area.micros === null) ? null : appsArea.reduce((sum, area) => sum + (area.micros ?? 0), 0);
  const rows = await Promise.all(services.map((service) => serviceRow(service, now, appsMicros)));
  const accounts: Partial<Record<ItemId, string>> = {};
  services.forEach((service, index) => {
    const account = rows[index].state === 'read' ? readableAccount(service) : null;
    if (account) accounts[service.item] = account;
  });

  const computerPace = paceByArea.get('computers')!;
  const computerSpent = month.areas.find((area) => area.key === 'computers')?.micros ?? 0;
  const limits: LimitRow[] = [
    limitRow('limit_computers', {
      used: computerSpent,
      counted: envelope.totalMicros,
      held: envelope.reservedMicros,
      ceiling: settings.poolCeilingMicros,
      pace: paceOfUse(computerPace.used, computerPace.firstAt, now),
      unpriced: computerPace.unpriced > 0,
      now,
      out: settings.poolCeilingMicros !== null && computersOut(envelope, settings.poolCeilingMicros),
    }),
    limitRow('limit_apps', { used: apps.everyone.usedMicros, counted: apps.everyone.usedMicros, ceiling: apps.everyone.limitMicros, pace: paceOfUse(appPace.used, appPace.firstAt, now), unpriced: appPace.unpriced > 0, now, out: apps.everyone.atLimit, free: appsFree(settings) }),
    limitRow('limit_speech', {
      used: apps.speech.usedSeconds,
      counted: apps.speech.usedSeconds,
      ceiling: settings.speechCeilingSeconds,
      pace: paceOfUse(Number(speechRecent._sum.quantity ?? 0), speechFirst?.occurredAt ?? null, now),
      now,
      out: settings.speechCeilingSeconds !== null && speechOut(apps.speech.usedSeconds, voice.limits.replySeconds, settings.speechCeilingSeconds),
    }),
  ];
  return {
    accounts,
    services: rows,
    limits,
    month,
    computers: { heldMicros: envelope.reservedMicros, setAsideMicros: envelope.keptStorageMicros + envelope.reserveMicros },
    speechSeconds: { used: apps.speech.usedSeconds, ceiling: settings.speechCeilingSeconds },
    // Their own reads failing leaves the balances and the days-left warnings working
    // Leave historical use on the Limits page. Only the warnings end when App steps become free.
    shares: await sharedLimits(now).then((shares) => appsFree(settings) ? shares.filter((share) => share.item !== 'share_apps') : shares).catch((error) => {
      // Reported, since the check carries on: the 50%, 75% and 100% warnings would otherwise stop unseen
      Sentry.captureException(error, { tags: { area: 'budget' } });
      console.error('[Budget] The shared limits could not be read:', error instanceof Error ? error.name : 'unknown');
      return null;
    }),
    settings,
  };
}

/** When it runs out, or null when that is further off than a date can hold: a balance that has barely moved gives millions of days. */
function runsOutOn(days: number, now: Date): string | null {
  const at = new Date(now.getTime() + days * DAY_MS);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/** What a row says if it is warned about. */
export function factsOf(row: ServiceRow | LimitRow, now: Date): WarningFacts {
  const out = row.outlook.out;
  const days = row.outlook.days;
  if ('state' in row) {
    return {
      item: row.item,
      fix: 'topup',
      days,
      out,
      percentLeft: row.percentLeft,
      remaining: row.remaining,
      unit: row.unit,
      renewsAt: row.renewsAt,
      runsOutAt: days !== null && !out ? runsOutOn(days, now) : null,
      resetsAt: null,
      room: row.remaining,
      blocked: row.blocked ?? false,
      nth: row.nth,
    };
  }
  return { item: row.item, fix: 'limit', days, out, percentLeft: null, remaining: null, unit: null, renewsAt: null, runsOutAt: row.runsOutAt, resetsAt: monthOf(now).end.toISOString(), room: row.room ?? null, atMost: row.outlook.atMost };
}

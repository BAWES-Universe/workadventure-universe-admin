import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { getAdapter } from '@/lib/app-adapter';
import { runReadyMade } from '@/lib/app-adapter/ready-made';
import { actionJudgeFor, ensureAppActionTools } from '@/lib/app-actions/grant';
import { checkAppUse } from '@/lib/app-connections';
import { isTimeZone, localParts, TIME_ZONE_KEY, zonedToUtc } from '@/lib/brick-item-time';

// Only Google Calendar: its free/busy query answers with busy intervals and nothing else (no titles,
// places or guests). https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query
export const CALENDAR_TOOLKIT = 'googlecalendar';
export const BUSY_TOOL = 'GOOGLECALENDAR_FREE_BUSY_QUERY';

/**
 * The answering Brick's own connected Google Calendar, or null. Only the connection its person already
 * gave this Brick counts: never another Brick's, a lent one or a universe's. Whether it may be used
 * right now is decided again at the moment of reading.
 */
export async function calendarGrant(db: Prisma.TransactionClient, brickId: string) {
  if (!getAdapter()) return null;
  const brick = await db.bot.findFirst({
    where: { id: brickId, roomId: null, enabled: true, deletedAt: null, goneAt: null },
    select: { ownerId: true },
  });
  if (!brick?.ownerId) return null;
  return db.botMcpServer.findFirst({
    where: {
      botId: brickId,
      enabled: true,
      connection: {
        ownerId: brick.ownerId,
        source: 'ready_made',
        providerToolkit: CALENDAR_TOOLKIT,
        providerAccountId: { not: null },
        providerConfirmedAt: { not: null },
      },
    },
    select: { id: true, connectionId: true, connection: { select: { ownerId: true } } },
  });
}

export async function hasFreeCalendar(tx: Prisma.TransactionClient, brickId: string): Promise<boolean> {
  return !!(await calendarGrant(tx, brickId));
}

/** What the answering Brick read the question to be asking about. The times themselves never come from a model. */
export const period = z.strictObject({
  from: z.iso.date(), to: z.iso.date(),
  part: z.enum(['day', 'morning', 'afternoon', 'evening']),
  only: z.boolean(),
});
export type Period = z.infer<typeof period>;
type Span = { start: number; end: number };

// The day starts at 9:00, as a new Cal.com schedule does: https://cal.com/help/availabilities/set-up-your-availability
// Afternoon from 12:00 and evening from 18:00 are CLDR's English day periods:
// https://unicode.org/cldr/charts/latest/supplemental/day_periods.html
const HOURS = { day: [9, 24], morning: [9, 12], afternoon: [12, 18], evening: [18, 24] } as const;
// A shorter gap than Google Calendar's default event is not offered as free time:
// https://knowledge.workspace.google.com/admin/calendar/set-the-default-duration-for-events-in-your-organization
const MIN_FREE = 60 * 60_000;
const QUARTER = 15 * 60_000;
const MINUTE = 60_000;
/** At most a week of days in one answer. */
const MAX_DAYS = 7;
const DAY = 24 * 60 * 60_000;

/** The asked days and hours, in the answering person's time zone. Null when the period is unclear or past. */
export function windows(asked: Period, zone: string, now: Date): Span[] | null {
  const first = Date.parse(asked.from + 'T00:00:00Z');
  const last = Date.parse(asked.to + 'T00:00:00Z');
  const days = Math.round((last - first) / DAY) + 1;
  if (!Number.isFinite(days) || days < 1 || days > MAX_DAYS) return null;
  const earliest = Math.ceil(now.getTime() / QUARTER) * QUARTER;
  const [from, to] = HOURS[asked.part];
  const found: Span[] = [];
  for (let day = first; day <= last; day += DAY) {
    const at = (hour: number) => {
      const date = new Date(day + (hour === 24 ? DAY : 0));
      return zonedToUtc(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), hour % 24, 0, zone);
    };
    const start = Math.max(at(from), earliest), end = at(to);
    if (end - start >= MIN_FREE) found.push({ start, end });
  }
  return found.length ? found : null;
}

const busySchema = z.array(z.object({ start: z.string(), end: z.string() }));
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** The busy intervals of Google's free/busy answer, or null for an error or a shape that is not it. */
export function busyOf(data: unknown): Span[] | null {
  const top = record(data);
  const calendars = record(top?.calendars ?? record(top?.response_data)?.calendars);
  const primary = record(calendars?.primary);
  if (!primary || (Array.isArray(primary.errors) && primary.errors.length)) return null;
  const list = busySchema.safeParse(primary.busy);
  if (!list.success) return null;
  const spans = list.data.map(slot => ({ start: Date.parse(slot.start), end: Date.parse(slot.end) }));
  return spans.every(slot => slot.start < slot.end) ? spans : null;
}

/**
 * Asks the Brick's calendar for busy times only. It counts and is refused like that Brick's own calendar
 * step: an App that is off, paused, held to "Asks first" or stopped gives nothing.
 */
async function readBusy(botId: string, start: number, end: number, callId: string): Promise<Span[] | null> {
  try {
    const grant = await calendarGrant(prisma, botId);
    if (!grant?.connectionId || !grant.connection?.ownerId) return null;
    const verdict = await checkAppUse(botId, grant.id, { forOwner: true, callId });
    if (!verdict?.allowed || !verdict.readyMade) return null;
    // A grant not yet brought over to App actions has no judge: bring it over first, and ask the person if there is still none
    await ensureAppActionTools(grant.id);
    const judge = await actionJudgeFor(botId, grant.connectionId);
    if (!judge || judge.judge(BUSY_TOOL).setting !== 'rightAway') return null;
    const outcome = await runReadyMade({
      botId, connectionId: grant.connectionId, ownerId: grant.connection.ownerId, tool: BUSY_TOOL, callId,
      arguments: { timeMin: new Date(start).toISOString(), timeMax: new Date(end).toISOString(), items: [{ id: 'primary' }] },
    });
    return outcome.status === 'done' && outcome.ok ? busyOf(outcome.data) : null;
  } catch (error) {
    console.error('[BrickFriends] Could not read busy times:', error instanceof Error ? error.message : 'unknown');
    return null;
  }
}

/** Each asked window less its busy times. */
export function freeIn(asked: Span[], busy: Span[]): { window: Span; free: Span[] }[] {
  const taken = [...busy].sort((a, b) => a.start - b.start);
  return asked.map(window => {
    const free: Span[] = [];
    let from = window.start;
    const add = (to: number) => {
      const slot = { start: Math.ceil(from / MINUTE) * MINUTE, end: Math.floor(to / MINUTE) * MINUTE };
      if (slot.end - slot.start >= MIN_FREE) free.push(slot);
    };
    for (const slot of taken) {
      if (slot.end <= from || slot.start >= window.end) continue;
      if (slot.start > from) add(slot.start);
      from = Math.max(from, slot.end);
    }
    if (from < window.end) add(window.end);
    return { window, free };
  });
}

export async function zoneOf(db: Prisma.TransactionClient, userId: string) {
  const saved = await db.userPreference.findUnique({ where: { userId_key: { userId, key: TIME_ZONE_KEY } }, select: { value: true } });
  return isTimeZone(saved?.value) ? saved.value : null;
}

/** "Dana is free Thursday 31 December from 8:00 PM." One line for each day with free time; built from the times alone. */
export function timesWords(input: {
  name: string; days: { window: Span; free: Span[] }[]; zone: string; askerZone: string | null; arabic: boolean;
}): string | null {
  const { name, zone, askerZone, arabic } = input;
  const locale = arabic ? 'ar-EG' : 'en-US';
  const part = (at: number, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, { timeZone: zone, ...options }).format(at).replace(/\u202f|\u00a0/g, ' ');
  const clock = (at: number) => part(at, { hour: 'numeric', minute: '2-digit', hour12: true });
  const offset = (at: number, timeZone: string) =>
    new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' }).formatToParts(at).find(x => x.type === 'timeZoneName')!.value;
  const lines = input.days.flatMap(({ free }) => {
    if (!free.length) return [];
    const at = free[0].start;
    const day = `${part(at, { weekday: 'long' })} ${part(at, { day: 'numeric' })} ${part(at, { month: 'long' })}`;
    const ranges = free.map(slot => {
      // Free until midnight reads as "from", with no end.
      const end = localParts(slot.end, zone);
      const open = end.hour === 0 && end.minute === 0;
      if (arabic) return `من ${clock(slot.start)}` + (open ? '' : ` إلى ${clock(slot.end)}`);
      return `from ${clock(slot.start)}` + (open ? '' : ` to ${clock(slot.end)}`);
    });
    const differs = !askerZone || offset(at, askerZone) !== offset(at, zone);
    const where = differs ? ` (${offset(at, zone)})` : '';
    return [arabic
      ? `وقت فراغ ${name}: ${day} ${ranges.join(' و')}${where}.`
      : `${name} is free ${day} ${ranges.join(' and ')}${where}.`];
  });
  return lines.length ? lines.join('\n') : null;
}

export type FreeTimes = { words: string; seal: string };
type Sealed = { asked: Period; free: [number, number][] };

/** The free times for one question, read from the Brick's calendar now. Null means no times: the person is asked. */
export async function freeTimes(input: {
  botId: string; name: string; zone: string; askerZone: string | null; arabic: boolean; asked: Period; callId: string; now?: Date;
}): Promise<FreeTimes | null> {
  const spans = windows(input.asked, input.zone, input.now ?? new Date());
  if (!spans) return null;
  const busy = await readBusy(input.botId, spans[0].start, spans[spans.length - 1].end, input.callId);
  if (!busy) return null;
  const days = freeIn(spans, busy);
  const words = timesWords({ ...input, days });
  const free = days.flatMap(day => day.free.map(slot => [slot.start, slot.end] as [number, number]));
  return words ? { words, seal: JSON.stringify({ asked: input.asked, free } satisfies Sealed) } : null;
}

export function readSeal(seal: string): Sealed {
  return JSON.parse(seal) as Sealed;
}

/** Whether every time that was shown, and has not passed, is still free in what was just read. */
export function stillFree(shown: string, fresh: FreeTimes, now = new Date()) {
  const later = readSeal(fresh.seal).free;
  const earliest = Math.ceil(now.getTime() / QUARTER) * QUARTER;
  return readSeal(shown).free.every(([start, end]) => {
    if (end <= now.getTime()) return false;
    const from = Math.max(start, Math.min(earliest, end - MIN_FREE));
    return later.some(([a, b]) => a <= from && b >= end);
  });
}

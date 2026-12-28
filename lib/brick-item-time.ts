/**
 * Time for goals and tasks (game #2002, Brick 11). No database here: when something is due, in the person's own time zone.
 *
 * A reminder, a schedule, a watch or a goal is due by one of four cadences:
 *  - `once`: one moment ("remind me at 5 pm"), kept as the instant it means.
 *  - `daily`: a time of day on chosen weekdays ("every workday at 7:30"), read on the clock of the time zone the item was
 *    set in. Travelling never moves it.
 *  - `every`: a number of minutes ("check every hour"), anchored on when it first fell due. It may keep to hours of the day
 *    (`from` and `to`, "8 AM to 11 PM", on the clock of the item's zone; `from` after `to` runs over midnight): it then runs
 *    at `from` and every so many minutes after it, up to `to`, and never outside them.
 *  - `none`: no timed check: a goal that waits for something (it says what in its own words).
 *
 * Clock changes: a time that does not exist (the clock jumps over it) runs at the next valid moment, which is the moment
 * the clock jumps; a time that happens twice runs once, the first time.
 */

export type Cadence =
  | { type: 'once'; at: string }
  | { type: 'daily'; time: string; days: number[] }
  | { type: 'every'; minutes: number; from?: string; to?: string }
  | { type: 'none' };

type Every = Extract<Cadence, { type: 'every' }>;
/** An `every` that keeps to hours of the day. */
export type Windowed = Every & { from: string; to: string };
export const hasHours = (cadence: Cadence): cadence is Windowed => cadence.type === 'every' && cadence.from !== undefined && cadence.to !== undefined;

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

/**
 * One name for the clock that has two: a routine that came with a template holds "Etc/UTC" until its owner has a zone (see
 * brick-template-use), so nobody's own choice is ever stored under that name. "UTC" is the same clock.
 */
export const ownZone = (zone: string): string => (zone === 'Etc/UTC' ? 'UTC' : zone);

/** Whether this is a time zone the runtime knows ("Asia/Kuwait", "Europe/London", "UTC"). */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let one = formatters.get(timeZone);
  if (!one) {
    one = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    formatters.set(timeZone, one);
  }
  return one;
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/** What the clock on the wall of `timeZone` reads at this instant. */
export function localParts(at: number, timeZone: string): LocalParts {
  const parts: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(at))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour === 24 ? 0 : parts.hour, minute: parts.minute };
}

/** Minutes the zone is ahead of UTC at this instant (Kuwait: 180). */
function offsetMinutes(at: number, timeZone: string): number {
  const local = localParts(at, timeZone);
  const asUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
  return Math.round((asUtc - Math.floor(at / MINUTE) * MINUTE) / MINUTE);
}

/**
 * The instant the wall clock of `timeZone` reads this date and time. A time that happens twice gives the first; a time that
 * does not exist gives the moment the clock jumps over it.
 */
export function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const before = offsetMinutes(wall - DAY, timeZone);
  const after = offsetMinutes(wall + DAY, timeZone);
  const valid: number[] = [];
  for (const offset of new Set([before, after])) {
    const candidate = wall - offset * MINUTE;
    if (offsetMinutes(candidate, timeZone) === offset) valid.push(candidate);
  }
  if (valid.length > 0) return Math.min(...valid);
  // The clock jumps over this time: the first instant the zone is on its new offset
  let low = wall - DAY;
  let high = wall + DAY;
  while (high - low > MINUTE) {
    const middle = Math.floor((low + high) / 2 / MINUTE) * MINUTE;
    if (offsetMinutes(middle, timeZone) === before) low = middle;
    else high = middle;
  }
  return high;
}

export const TIME_OF_DAY = /^([01]\d|2[0-3]):([0-5]\d)$/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A cadence as the bot server sends it, or null when it is not one. Days are 0 (Sunday) to 6, each once, in order. */
export function readCadence(value: unknown): Cadence | null {
  if (!isRecord(value)) return null;
  if (value.type === 'none') return { type: 'none' };
  if (value.type === 'once') {
    if (typeof value.at !== 'string') return null;
    // A moment names its own offset (Z or +03:00). Without one it would be read on the server's clock, not the person's
    if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(value.at)) return null;
    const at = new Date(value.at);
    return Number.isNaN(at.getTime()) ? null : { type: 'once', at: at.toISOString() };
  }
  if (value.type === 'every') {
    if (typeof value.minutes !== 'number' || !Number.isInteger(value.minutes) || value.minutes < 1 || value.minutes > 525_600) return null;
    if (value.from === undefined && value.to === undefined) return { type: 'every', minutes: value.minutes };
    // Hours of a day only mean something for a wait shorter than a day, and need both ends
    if (typeof value.from !== 'string' || !TIME_OF_DAY.test(value.from) || typeof value.to !== 'string' || !TIME_OF_DAY.test(value.to)) return null;
    if (value.from === value.to || value.minutes >= 24 * 60) return null;
    return { type: 'every', minutes: value.minutes, from: value.from, to: value.to };
  }
  if (value.type === 'daily') {
    if (typeof value.time !== 'string' || !TIME_OF_DAY.test(value.time)) return null;
    if (!Array.isArray(value.days) || value.days.length === 0 || value.days.length > 7) return null;
    const days = [...new Set(value.days)];
    if (days.length !== value.days.length || !days.every((day) => typeof day === 'number' && Number.isInteger(day) && day >= 0 && day <= 6)) return null;
    return { type: 'daily', time: value.time, days: (days as number[]).sort((a, b) => a - b) };
  }
  return null;
}

/** The first moment strictly after `after` that a daily cadence falls on, in this zone. */
function nextDaily(cadence: { time: string; days: number[] }, timeZone: string, after: number): number | null {
  const [hour, minute] = cadence.time.split(':').map(Number);
  const today = localParts(after, timeZone);
  // A week and a day always holds one of any weekday, and one more for a clock change that moves it
  for (let ahead = 0; ahead <= 8; ahead++) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + ahead));
    if (!cadence.days.includes(date.getUTCDay())) continue;
    const at = zonedToUtc(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), hour, minute, timeZone);
    if (at > after) return at;
  }
  return null;
}

const minuteOfDay = (time: string): number => {
  const [hour, minute] = time.split(':').map(Number);
  return hour * 60 + minute;
};
/** How long the hours are, in minutes (over midnight when `from` is after `to`). */
const windowLength = (cadence: Windowed): number => (minuteOfDay(cadence.to) - minuteOfDay(cadence.from) + 24 * 60) % (24 * 60);

/** Whether the wall clock of `timeZone` is inside the hours at this instant (both ends count). */
export function withinHours(cadence: Windowed, timeZone: string, at: Date): boolean {
  const local = localParts(at.getTime(), timeZone);
  const minute = local.hour * 60 + local.minute;
  const end = minuteOfDay(cadence.to);
  if ((minute - minuteOfDay(cadence.from) + 24 * 60) % (24 * 60) > windowLength(cadence)) return false;
  // Before midnight in an overnight window, closing is tomorrow. Otherwise count the exact
  // closing instant, not the rest of its minute. If the clock repeats, the first closing stands.
  return minute > end || at.getTime() <= zonedToUtc(local.year, local.month, local.day, 0, end, timeZone);
}

/** The first run strictly after `after` of a cadence that keeps to hours: `from`, then every step after it up to `to`, each day. */
function nextInHours(cadence: Windowed, timeZone: string, after: number): number | null {
  const start = minuteOfDay(cadence.from);
  const length = windowLength(cadence);
  const today = localParts(after, timeZone);
  const point = (day: number, minutes: number) => zonedToUtc(today.year, today.month, today.day + day, 0, start + minutes, timeZone);
  // The shortest gap the hours themselves make by the wall clock, also from a day's last run round to the next day's first.
  // One run a day has none to keep: it is a time of day, and stays one across a clock change.
  const closest = length < cadence.minutes ? 0 : repeatMinutes(cadence)! * MINUTE;
  // Clocks that change around these days can bring two times closer than that. The days are then walked in order from two back
  // and the time that comes too soon is left out, so which are kept never depends on `after`
  const changed = point(2, length) - point(-2, 0) !== (4 * 24 * 60 + length) * MINUTE;
  let kept = -Infinity;
  // Yesterday's hours may run over midnight into now
  for (let ahead = changed ? -2 : -1; ahead <= 2; ahead++) {
    // Otherwise skip straight to about where `after` falls
    let step = changed ? 0 : Math.max(0, Math.floor((after - point(ahead, 0)) / (cadence.minutes * MINUTE)) - 1);
    for (; step * cadence.minutes <= length; step++) {
      const at = point(ahead, step * cadence.minutes);
      // A time the clock skips is moved past the gap, which can be past the end of the hours: that one is not in them
      if (!withinHours(cadence, timeZone, new Date(at)) || (changed && at - kept < closest)) continue;
      if (at > after) return at;
      kept = at;
    }
  }
  return null;
}

/**
 * When it is first due, counted from `from` (when it was set or switched on again): `once` its own moment (nothing when that
 * is already past), `daily` the next such time, `every` one step on (or, when it keeps to hours, the next run in them),
 * `none` never.
 */
export function firstDue(cadence: Cadence, timeZone: string, from: Date): Date | null {
  switch (cadence.type) {
    case 'once': {
      const at = Date.parse(cadence.at);
      return at > from.getTime() ? new Date(at) : null;
    }
    case 'daily': {
      const at = nextDaily(cadence, timeZone, from.getTime());
      return at === null ? null : new Date(at);
    }
    case 'every': {
      if (!hasHours(cadence)) return new Date(from.getTime() + cadence.minutes * MINUTE);
      const at = nextInHours(cadence, timeZone, from.getTime());
      return at === null ? null : new Date(at);
    }
    case 'none':
      return null;
  }
}

/**
 * When it is due after the occurrence that was due at `dueAt`, with `now` as the clock. Never one that is already past:
 * after an outage this skips every missed occurrence but the one being run now, so there is never a backlog. Null when it
 * does not come again.
 */
export function nextDue(cadence: Cadence, timeZone: string, dueAt: Date, now: Date): Date | null {
  switch (cadence.type) {
    case 'once':
    case 'none':
      return null;
    case 'daily': {
      const at = nextDaily(cadence, timeZone, Math.max(dueAt.getTime(), now.getTime()));
      return at === null ? null : new Date(at);
    }
    case 'every': {
      if (hasHours(cadence)) {
        const at = nextInHours(cadence, timeZone, Math.max(dueAt.getTime(), now.getTime()));
        return at === null ? null : new Date(at);
      }
      const step = cadence.minutes * MINUTE;
      const behind = Math.max(0, now.getTime() - dueAt.getTime());
      return new Date(dueAt.getTime() + (Math.floor(behind / step) + 1) * step);
    }
  }
}

/**
 * Snooze on a repeating cadence (`every`, `daily`): it moves ONE occurrence and never the rule. The upcoming occurrence is
 * `upcoming` (when the item is next due, or null); the regular one after it is what the recurrence says, never counted from the snoozed
 * moment, so an hourly task due at 08:00 and snoozed to 08:10 still runs 09:00 after it (and a daily one keeps its time of day).
 *
 * Collision: the snoozed occurrence only ever comes before the next regular one. When `now + minutes` would reach it or pass it
 * (a 90 minute snooze of an hourly task) the two are one run, at the regular time: nothing is snoozed (`snoozed` false) and the
 * recurrence is untouched, so the run is never doubled and never later than the rule says.
 *
 * Minutes are real minutes, so a clock change or travelling never moves a snoozed occurrence; a daily rule is read on its own zone.
 * Null for a cadence that does not repeat (a one-off moves itself).
 */
export function snoozePlan(cadence: Cadence, timeZone: string, upcoming: Date | null, now: Date, minutes: number): { nextDueAt: Date; regularDueAt: Date | null; snoozed: boolean } | null {
  if (cadence.type !== 'every' && cadence.type !== 'daily') return null;
  // The regular occurrence that comes next: the upcoming one if it is still ahead, otherwise (it is due and not yet run, which this
  // snooze moves) the first one after it that is still to come, the same as when it is run
  const regular = upcoming && upcoming.getTime() > now.getTime() ? upcoming : upcoming ? nextDue(cadence, timeZone, upcoming, now) : firstDue(cadence, timeZone, now);
  const later = new Date(now.getTime() + minutes * MINUTE);
  if (!regular) return { nextDueAt: later, regularDueAt: null, snoozed: true };
  if (later.getTime() < regular.getTime()) return { nextDueAt: later, regularDueAt: regular, snoozed: true };
  return { nextDueAt: regular, regularDueAt: null, snoozed: false };
}

/** The shortest gap between two runs of a cadence, in minutes, to compare with "shortest repeat". Null when it does not repeat. */
export function repeatMinutes(cadence: Cadence): number | null {
  if (cadence.type === 'every') {
    if (!hasHours(cadence)) return cadence.minutes;
    // Also the gap from a day's last run round to the next day's first
    const steps = Math.floor(windowLength(cadence) / cadence.minutes);
    return steps === 0 ? 24 * 60 : Math.min(cadence.minutes, 24 * 60 - steps * cadence.minutes);
  }
  if (cadence.type === 'daily') {
    // The shortest gap between two chosen weekdays, counting the wrap from the last one round to the first (one day: a week)
    const days = [...cadence.days].sort((a, b) => a - b);
    let gap = 7;
    for (let index = 0; index < days.length; index++) {
      const next = index + 1 < days.length ? days[index + 1] : days[0] + 7;
      gap = Math.min(gap, next - days[index]);
    }
    return gap * 24 * 60;
  }
  return null;
}

export const TIME_ZONE_KEY = 'timeZone';
export const WORKWEEK_KEY = 'workweek';

/** The days a Brick works the week by (0 is Sunday): Sun to Thu, Mon to Fri, or the days the person named. Never guessed from a country. */
export function readWorkweek(value: unknown): number[] | null {
  if (value === 'sun-thu') return [0, 1, 2, 3, 4];
  if (value === 'mon-fri') return [1, 2, 3, 4, 5];
  if (typeof value === 'object' && value !== null && Array.isArray((value as { days?: unknown }).days)) {
    const days = (value as { days: unknown[] }).days;
    const clean = [...new Set(days)];
    if (clean.length > 0 && clean.length <= 7 && clean.every((day) => typeof day === 'number' && Number.isInteger(day) && day >= 0 && day <= 6)) return (clean as number[]).sort((a, b) => a - b);
  }
  return null;
}

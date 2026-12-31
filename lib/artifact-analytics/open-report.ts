// Minimum contributing people, from OHDSI's published disclosure rule:
// https://github.com/OHDSI/CohortMethod/blob/dd1a2a856ef608547a99d3db2d60d5c872f80dc6/docs/reference/exportToCsv.md
const MIN_PEOPLE = 5;

export interface OpenDay {
  day: string;
  game: number;
  public: number;
  capped: boolean;
  people: number;
  gamePeople: number;
  publicPeople: number;
}

export interface OpenPopulation {
  week: number;
  month: number;
  all: number;
  middle: number;
  older: number;
}

type Point = { date: string; opened: number };
interface OpenRange {
  opened: number | null;
  people: number | null;
  small?: boolean;
  capped: boolean;
  sources: { game: number; public: number } | null;
  series: Point[] | null;
}

export interface OpenReport {
  since: string | null;
  ranges: Record<'7' | '30' | 'all', OpenRange>;
}

// The dates are already local calendar dates. Advancing the label in UTC avoids DST arithmetic.
export function shiftDay(day: string, by: number): string {
  const date = new Date(day);
  date.setUTCDate(date.getUTCDate() + by);
  return date.toISOString().slice(0, 10);
}

function series(days: OpenDay[], start: string | null, end: string): Point[] {
  const totals = new Map<string, number>();
  for (const day of days) {
    const date = start ? day.day : day.day.slice(0, 7) + '-01';
    totals.set(date, (totals.get(date) ?? 0) + day.game + day.public);
  }
  if (!start) return Array.from(totals, ([date, opened]) => ({ date, opened }));
  const points: Point[] = [];
  for (let date = start; date < end; date = shiftDay(date, 1)) points.push({ date, opened: totals.get(date) ?? 0 });
  return points;
}

/**
 * Decide all ranges together. No caller-supplied dates or dimension filters. Preserve the
 * seven-day eye even for a small group, but suppress a larger total when subtracting the
 * smaller one could isolate fewer than five participants or newly counted accounts.
 * Day and source figures appear only if every nonempty underlying cell is safe, including
 * cells on either side of the moving cutoffs. A guest receipt never proves a distinct person.
 */
export function discloseOpens(days: OpenDay[], people: OpenPopulation, until: string, since: string | null): OpenReport {
  const week = shiftDay(until, -7);
  const month = shiftDay(until, -30);
  const unsafe = (start: string | null, end: string, contributing: number, additional: number) =>
    days.some((d) => (!start || d.day >= start) && d.day < end && d.game + d.public > 0) &&
    (contributing < MIN_PEOPLE || (additional > 0 && additional < MIN_PEOPLE));
  const hideMonth = unsafe(month, week, people.middle, people.month - people.week);
  const hideAll = hideMonth || unsafe(null, month, people.older, people.all - people.month);
  // Never offer a finer partition on a wider range than the narrow range would allow.
  // Otherwise subtracting a published day from a source can undo suppression.
  const range = (start: string | null, distinct: number, hidden: boolean): OpenRange => {
    if (hidden) return { opened: null, people: null, capped: false, sources: null, series: null };
    const rows = days.filter((d) => !start || d.day >= start);
    const splitSafe = rows.every((d) => (!d.game || d.gamePeople >= MIN_PEOPLE) && (!d.public || d.publicPeople >= MIN_PEOPLE));
    const game = rows.reduce((sum, d) => sum + d.game, 0);
    const link = rows.reduce((sum, d) => sum + d.public, 0);
    const small = distinct < MIN_PEOPLE;
    const detail = !small && rows.every((d) => d.game + d.public === 0 || d.people >= MIN_PEOPLE);
    return {
      opened: game + link,
      people: small ? null : distinct,
      small,
      capped: rows.some((d) => d.capped),
      series: detail ? series(rows, start, until) : null,
      sources: detail && splitSafe ? { game, public: link } : null,
    };
  };
  return {
    since,
    ranges: { '7': range(week, people.week, false), '30': range(month, people.month, hideMonth), all: range(null, people.all, hideAll) },
  };
}

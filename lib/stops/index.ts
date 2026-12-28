import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { getAdapter } from '@/lib/app-adapter';
import { getCapabilityPause } from '@/lib/capability-pause';
import { isWindingDown, windingDownSince } from '@/lib/computer';
import { getComputerProvider } from '@/lib/computer-provider';
import { giveBackOverview } from '@/lib/computer-fault-ops';
import { instantPauseNow, instantRetryAt } from '@/lib/instant/recover';
import { heldInstantTools, heldWaitMinutes } from '@/lib/instant/held';
import { getInstantLimits, getInstantPause, type InstantPause } from '@/lib/instant/state';
import { instantActionName, instantAppOf, type InstantLimits } from '@/lib/instant/values';
import { peopleStopped, type StopKey } from '@/lib/stops/noticed';
import { codeJobPauseNow, codeJobRetryAt } from '@/lib/workbench/state';

export type { StopKey };

/**
 * Everything that has stopped, in one shape: what broke, who it reaches, what fixes it and what happens next (the Status page and
 * what an admin's Brick tells them). A new kind of stop is one more function in `SOURCES`.
 */

export interface StopLink {
  label: string;
  /** An https address, or an Orbit page ("/admin/..."). */
  href: string;
}

export interface Stop {
  key: StopKey;
  title: string;
  cause: string;
  since: string | null;
  /** How many people have met it since it began. */
  people: number;
  /** Said under "Who notices" instead of the usual words. */
  who?: string;
  /** When the "tomorrow" in `after` is: the page says "later today" once that day has come. */
  tomorrowAt?: string;
  fix: string;
  after: string;
  /** When Universe next tries by itself, when there is such a time. */
  retryAt: string | null;
  link: StopLink | null;
  /** `try-again`: it stopped itself. `start-again`: a person stopped it, before the buttons were removed. */
  action: 'try-again' | 'start-again' | null;
  /** Jobs on computers that are not finished, for a stop made by hand. */
  jobsWaiting?: number;
  /** The stop's own reason: when it changes while still stopped, the admins are told again. */
  why: string;
}

export interface Working {
  key: string;
  name: string;
  detail: string;
  /** Something really worked or is really on: only then is it called working. */
  proven: boolean;
}

export interface Overview {
  stops: Stop[];
  working: Working[];
  /** What the checks on this server look at, by name. */
  checked: string[];
  /** What could not be read this time. */
  missing: string[];
  /** When every check last answered. */
  lastFullAt: string | null;
}

/** The account page of the service Instant Apps and Apps run on, where credit is added. */
const SERVICE_ACCOUNT: StopLink = { label: 'Open the service’s account page', href: 'https://dashboard.composio.dev' };

const BY_HAND = {
  fix: 'Nothing is broken. Start it when you want it back.',
  after: 'It stays stopped until you do.',
  retryAt: null,
  link: null,
  action: 'start-again' as const,
};

/** After "every": "5 minutes", "hour", "2 hours", "7 days". */
const minutesWords = (minutes: number): string =>
  minutes === 1 ? 'minute' : minutes === 60 ? 'hour' : minutes >= 2880 && minutes % 1440 === 0 ? `${minutes / 1440} days` : minutes > 60 && minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} minutes`;

/** What the runs before a "too many failures" stop show. */
async function failureWords(pause: InstantPause, windowMinutes: number): Promise<string> {
  const at = pause.at ? new Date(pause.at) : new Date();
  const finishedAt = { gte: new Date(at.getTime() - windowMinutes * 60_000), lte: at };
  const [done, failed] = await Promise.all([
    prisma.instantRun.count({ where: { state: { in: ['succeeded', 'failed'] }, finishedAt } }),
    prisma.instantRun.groupBy({ by: ['toolkit'], where: { state: 'failed', finishedAt, OR: [{ reason: null }, { reason: { not: 'invalid_request' } }] }, _count: { _all: true } }),
  ]);
  const count = failed.reduce((sum, row) => sum + row._count._all, 0);
  if (count === 0) return 'Too many runs failed, so Universe stopped sending work.';
  const most = [...failed].sort((a, b) => b._count._all - a._count._all)[0];
  const app = instantAppOf(most.toolkit)?.name ?? most.toolkit;
  return `${count} of ${Math.max(done, count)} runs failed${count > 1 ? ', most of them ' : ': '}${app}. Universe stopped sending work.`;
}

/**
 * Back after an empty balance with no run yet to show it was filled: still said, so the page never calls it working on a try
 * that has not happened. It goes once a run works, or after the quiet time in Limits.
 */
async function unproven(pause: InstantPause, now: Date): Promise<Stop | null> {
  if (!pause.emptySince || !pause.resumedAt || now.getTime() - Date.parse(pause.resumedAt) >= (await getInstantLimits()).quietMinutes * 60_000) return null;
  if ((await prisma.instantRun.count({ where: { state: 'succeeded', finishedAt: { gte: new Date(pause.resumedAt) } } })) > 0) return null;
  return {
    key: 'instant',
    why: 'provider_empty',
    since: pause.emptySince,
    people: await peopleStopped('instant', pause.emptySince),
    title: 'Instant Apps are being tried again',
    cause: 'The service they run on last said its account is out of credit, and nothing has run since.',
    fix: 'Add credit at that service, if you have not yet.',
    after: 'The next run tries it. They show as working once one does.',
    retryAt: null,
    link: SERVICE_ACCOUNT,
    action: null,
  };
}

async function instantStop(now: Date): Promise<Stop | null> {
  const pause = await instantPauseNow(now);
  if (!pause.paused) return unproven(pause, now);
  const base = { key: 'instant' as const, why: pause.reason ?? 'unknown', since: pause.at, people: await peopleStopped('instant', pause.at) };
  if (pause.reason === 'manual') return { ...base, ...BY_HAND, title: 'Instant Apps are stopped', cause: 'Someone stopped them by hand, before the Pause buttons were removed.' };
  if (pause.reason === 'unreadable') {
    return { ...base, title: 'Instant Apps are resting', cause: 'Universe could not read whether they are stopped, so nothing runs.', fix: 'Nothing for you to do.', after: 'It clears when the database answers again.', retryAt: null, link: null, action: null };
  }
  const limits = await getInstantLimits();
  const window = limits.pauseWindowMinutes;
  const stop = { ...base, since: pause.since ?? pause.at, people: await peopleStopped('instant', pause.since ?? pause.at), title: 'Instant Apps are resting', retryAt: instantRetryAt(pause, limits), action: 'try-again' as const };
  switch (pause.reason) {
    case 'provider_empty':
      return {
        ...stop,
        cause: 'The service they run on says its account is out of credit.',
        fix: 'Add credit at that service.',
        after: `It tries again every ${minutesWords(limits.emptyRetryMinutes)} and starts by itself.`,
        link: SERVICE_ACCOUNT,
      };
    case 'price_over_top':
    case 'price_drift':
      return {
        ...stop,
        cause: pause.reason !== 'price_over_top' ? 'The service’s prices went above what Universe charges.' : Object.keys(await heldInstantTools(now)).length > 1 ? 'A second App action cost more than expected.' : 'A run cost more than the most Universe allows for it.',
        fix: 'Universe needs the new price, or the service has to bring it down.',
        after: 'It reads the prices again by itself and starts only when none is higher.',
        link: null,
      };
    default:
      return { ...stop, cause: await failureWords(pause, window), fix: 'Usually nothing: the service has to start answering again.', after: 'It tries again by itself, waiting longer each time it fails again.', link: null };
  }
}

/** "tomorrow" for a day, else "after …". */
const inWords = (minutes: number): string => (minutes === 1440 ? 'tomorrow' : `after ${minutesWords(minutes)}`);

/** "7 days, then 30": the second unit is not said twice when it is the same. */
const thenWords = (second: number, later: number): string => (second % 1440 === 0 && later % 1440 === 0 && second >= 2880 ? `${minutesWords(second)}, then ${later / 1440}` : `${minutesWords(second)}, then ${minutesWords(later)}`);

/** What happens next for an action that has cost too much this many times in a row. */
function nextTries(times: number, limits: InstantLimits): string {
  const { heldFirstMinutes: first, heldSecondMinutes: second, heldLaterMinutes: later } = limits;
  if (times <= 1) return `It tries again ${inWords(first)}. Still too much? Then after ${thenWords(second, later)}.`;
  if (times === 2) return `It tries again ${inWords(second)}. Still too much? Then after ${second % 1440 === 0 && later % 1440 === 0 && second >= 2880 ? later / 1440 : minutesWords(later)}.`;
  return `It tries again ${inWords(later)}.`;
}

/** App actions resting for having cost more than Universe charges for them (lib/instant/held). */
async function heldToolStop(now: Date): Promise<Stop | null> {
  const held = await heldInstantTools(now);
  const tools = Object.keys(held).sort();
  if (tools.length === 0) return null;
  const limits = await getInstantLimits();
  const since = new Date(Math.min(...tools.map((tool) => Date.parse(held[tool].at)))).toISOString();
  // The one that comes back first says when
  const dueAt = (tool: string) => Date.parse(held[tool].at) + heldWaitMinutes(held[tool].times, limits) * 60_000;
  const next = [...tools].sort((a, b) => dueAt(a) - dueAt(b))[0];
  const due = now.getTime() >= dueAt(next);
  const one = tools.length === 1;
  // With every action resting too, the others are not said to work
  const all = (await getInstantPause()).paused;
  const people = await peopleStopped('instant-price', since);
  return {
    key: 'instant-price',
    why: tools.map((tool) => `${tool}:${held[tool].times}`).join(','),
    since,
    people,
    ...(all || people === 0 ? {} : { who: people === 1 ? '1 person. Their Brick uses something else for now.' : `${people.toLocaleString('en')} people. Their Bricks use something else for now.` }),
    title: `${tools.map(instantActionName).join(' and ')} ${one ? 'is' : 'are'} resting`,
    cause: `${one ? 'It' : 'They'} cost more than expected, so Universe stopped ${one ? 'it' : 'them'}.${all ? '' : ' All other Apps still work.'}`,
    fix: 'Nothing for you to do. Universe checks the price by itself.',
    after: due ? 'It tries again once the price checks out.' : nextTries(held[next].times, limits),
    ...(!due && heldWaitMinutes(held[next].times, limits) === 1440 ? { tomorrowAt: new Date(dueAt(next)).toISOString() } : {}),
    retryAt: null,
    link: null,
    action: null,
  };
}

async function codeJobStop(now: Date): Promise<Stop | null> {
  const pause = await codeJobPauseNow(now);
  if (!pause.paused) return null;
  const base = { key: 'code-jobs' as const, why: pause.reason ?? 'unknown', since: pause.at, people: await peopleStopped('code-jobs', pause.at) };
  if (pause.reason === 'manual') return { ...base, ...BY_HAND, title: 'Code jobs are stopped', cause: 'Someone stopped them by hand.' };
  if (pause.reason === 'unreadable') {
    return { ...base, title: 'Code jobs are resting', cause: 'Universe could not read whether they are stopped, so nothing starts.', fix: 'Nothing for you to do.', after: 'It clears when the database answers again.', retryAt: null, link: null, action: null };
  }
  return {
    ...base,
    title: 'Code jobs are resting',
    cause: 'The AI service ran tools of its own during a job, which Universe does not allow, so no new job starts.',
    fix: 'The service has to stop doing that. Ask your Brick if it happens again.',
    after: 'Universe tries one job again by itself, waiting twice as long each time it happens again.',
    retryAt: await codeJobRetryAt(pause, await getInstantLimits()),
    link: null,
    action: 'try-again',
  };
}

async function computerRouteStop(): Promise<Stop | null> {
  if (!getComputerProvider()) return null;
  const overview = await giveBackOverview();
  const stopped = overview.routes.filter((route) => route.paused);
  if (stopped.length === 0) return null;
  const window = (await getInstantLimits()).pauseWindowMinutes;
  return {
    key: 'computer-route',
    why: 'failing',
    title: 'Computer work is resting',
    cause: `The AI that computer jobs run on failed for ${Math.max(...stopped.map((route) => route.failedPeople))} people in the last ${minutesWords(window)}, so Universe stopped sending it work.`,
    since: null,
    people: Math.max(...stopped.map((route) => route.failedPeople)),
    fix: 'Usually nothing. If it goes on, check the AI service’s key and balance.',
    after: `It starts by itself after ${window === 60 ? 'an hour' : window === 1 ? 'a minute' : minutesWords(window)} without failures.`,
    retryAt: null,
    link: { label: 'Open Universe AI', href: '/admin/ai-providers' },
    action: null,
  };
}

async function appsStop(): Promise<Stop | null> {
  const pause = await getCapabilityPause('apps');
  if (!pause.paused) return null;
  return {
    key: 'apps',
    why: pause.reason ?? 'manual',
    since: pause.at,
    people: await peopleStopped('apps', pause.at),
    ...(pause.reason === 'unreadable'
      ? { title: 'Apps are resting', cause: 'Universe could not read whether they are stopped, so nothing runs.', fix: 'Nothing for you to do.', after: 'It clears when the database answers again.', retryAt: null, link: null, action: null }
      : { ...BY_HAND, title: 'Apps are stopped', cause: 'Someone stopped them by hand, before the Pause buttons were removed.' }),
  };
}

async function computersStop(): Promise<Stop | null> {
  const [pause, winding] = await Promise.all([getCapabilityPause('computers'), isWindingDown()]);
  if (!pause.paused && !winding) return null;
  // A wind-down on its own began when it was started, not when a Pause was
  const since = pause.at ?? (await windingDownSince());
  // Jobs in line start by themselves once computers are back; one the person or their month paused does not
  const jobsWaiting = await prisma.computerJob.count({ where: { status: 'queued', OR: [{ queuedFor: null }, { queuedFor: { not: 'paused' } }] } });
  return {
    key: 'computers',
    why: pause.reason ?? 'manual',
    since,
    people: await peopleStopped('computers', since),
    ...(pause.reason === 'unreadable'
      ? { title: 'Brick computers are resting', cause: 'Universe could not read whether they are stopped, so no job starts.', fix: 'Nothing for you to do.', after: 'It clears when the database answers again.', retryAt: null, link: null, action: null }
      : { ...BY_HAND, title: 'Brick computers are stopped', cause: 'Someone stopped them by hand, before the Pause buttons were removed.', jobsWaiting }),
  };
}

const SOURCES: { key: StopKey; name: string; read: (now: Date) => Promise<Stop | null> }[] = [
  { key: 'instant', name: 'Instant Apps', read: instantStop },
  { key: 'instant-price', name: 'Instant Apps', read: heldToolStop },
  { key: 'code-jobs', name: 'code jobs', read: codeJobStop },
  { key: 'computer-route', name: 'Brick computers', read: () => computerRouteStop() },
  { key: 'apps', name: 'connected Apps', read: () => appsStop() },
  { key: 'computers', name: 'Brick computers', read: () => computersStop() },
];

/** What has stopped now. A source that cannot be read fails the whole read: nothing is told on a guess. */
export async function readStops(now: Date = new Date()): Promise<Stop[]> {
  const stops = await Promise.all(SOURCES.map((source) => source.read(now)));
  return stops.filter((stop): stop is Stop => stop !== null);
}

const CHECKED_AT_KEY = 'status-checked-at';

/**
 * What the Status page shows. A check that cannot be read is named as missing, so the page says it is incomplete instead of
 * guessing, and says when every check last answered.
 */
export async function readOverview(now: Date = new Date(), today: Date | null = null): Promise<Overview> {
  const results = await Promise.allSettled(SOURCES.map((source) => source.read(now)));
  const stops: Stop[] = [];
  const missing = new Set<string>();
  const failed = (name: string, error: unknown) => {
    missing.add(name);
    Sentry.captureException(error, { tags: { area: 'stops' } });
    console.error(`[Stops] Could not check ${name}:`, error instanceof Error ? error.message : 'unknown');
  };
  results.forEach((result, i) => {
    if (result.status === 'rejected') failed(SOURCES[i].name, result.reason);
    else if (result.value) stops.push(result.value);
  });

  const set = [getComputerProvider() ? 'Brick computers' : null, getAdapter()?.instant ? 'Instant Apps' : null].filter((name): name is string => name !== null);
  // A stop of anything else is named too, so the line under the title covers every card
  const checked = [...new Set([...set, ...stops.map((stop) => SOURCES.find((source) => source.key === stop.key)!.name)])];

  let working: Working[] = [];
  try {
    // Nothing that could not be checked gets a line
    working = (await readWorking(stops, now, today)).filter((row) => !missing.has(row.name));
  } catch (error) {
    set.forEach((name) => failed(name, error));
  }

  let lastFullAt: string | null = null;
  try {
    if (missing.size === 0) {
      lastFullAt = now.toISOString();
      await prisma.appSetting.upsert({ where: { key: CHECKED_AT_KEY }, create: { key: CHECKED_AT_KEY, value: lastFullAt }, update: { value: lastFullAt } });
    } else {
      const saved = (await prisma.appSetting.findUnique({ where: { key: CHECKED_AT_KEY } }))?.value;
      lastFullAt = typeof saved === 'string' ? saved : null;
    }
  } catch (error) {
    console.error('[Stops] Could not keep when every check answered:', error instanceof Error ? error.message : 'unknown');
  }

  return { stops, working, checked, missing: [...missing], lastFullAt };
}

const count = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

/**
 * The rest, each with one true fact about the last day. Only what has a check behind it gets a line: AI replies and connected
 * Apps have none yet, so calling them working would be a guess. A thing that is not set up on this server has no line either.
 */
export async function readWorking(stops: Stop[], now: Date = new Date(), today: Date | null = null): Promise<Working[]> {
  // The viewer's own "today" when it is one, else the last 24 hours
  const sinceTheirs = today !== null && today.getTime() <= now.getTime() && now.getTime() - today.getTime() <= 26 * 60 * 60_000;
  const day = { gte: sinceTheirs ? today : new Date(now.getTime() - 24 * 60 * 60_000) };
  const period = sinceTheirs ? 'today' : 'in the last 24 hours';
  const stopped = new Set(stops.map((stop) => stop.key));
  const rows: Working[] = [];
  if (getComputerProvider() && !stopped.has('computers') && !stopped.has('computer-route')) {
    const on = await prisma.brickComputer.count({ where: { machine: { in: ['waking', 'working', 'restoring'] } } });
    rows.push({ key: 'computers', name: 'Brick computers', detail: on === 0 ? 'None are on' : `${on} ${on === 1 ? 'is' : 'are'} on`, proven: on > 0 });
  }
  if (getAdapter()?.instant && !stopped.has('instant')) {
    // Every run that went out is counted, worked or not, so a card about today's run never sits above "no runs". Only one that worked proves it.
    const [runs, worked] = await Promise.all([
      prisma.instantRun.count({ where: { OR: [{ sentAt: day }, { state: 'succeeded', finishedAt: day }] } }),
      prisma.instantRun.count({ where: { state: 'succeeded', finishedAt: day } }),
    ]);
    rows.push({ key: 'instant', name: 'Instant Apps', detail: runs === 0 ? `No runs ${period}` : `${count(runs, 'run')} ${period}`, proven: worked > 0 });
  }
  return rows;
}

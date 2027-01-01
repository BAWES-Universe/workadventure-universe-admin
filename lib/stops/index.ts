import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { getAdapter } from '@/lib/app-adapter';
import { getCapabilityPause } from '@/lib/capability-pause';
import { isWindingDown, windingDownSince } from '@/lib/computer';
import { getComputerProvider } from '@/lib/computer-provider';
import { giveBackOverview } from '@/lib/computer-fault-ops';
import { heldInstantTools, heldWaitMinutes } from '@/lib/instant/held';
import { instantPauseNow, instantRetryAt } from '@/lib/instant/recover';
import { getInstantLimits, getInstantPause, type InstantPause } from '@/lib/instant/state';
import { instantActionName, instantAppOf } from '@/lib/instant/values';
import { peopleStopped, type StopKey } from '@/lib/stops/noticed';
import { codeJobPauseNow, codeJobRetryAt, getCodeJobPause } from '@/lib/workbench/state';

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

interface Reading {
  key: StopKey;
  windowMinutes?: number;
  failures?: { count: number; total: number; app: string };
  since: string | null;
  /** How many people have met it since it began. */
  people: number;
  /** Said under "Who notices" instead of the usual words. */
  who?: string;
  /** When the "tomorrow" in `after` is: the page says "later today" once that day has come. */
  tomorrowAt?: string;
  /** When Universe next tries by itself, when there is such a time. */
  retryAt: string | null;
  /** `try-again`: it stopped itself. `start-again`: a person stopped it, before the buttons were removed. */
  action: 'try-again' | 'start-again' | null;
  /** Jobs on computers that are not finished, for a stop made by hand. */
  jobsWaiting?: number;
  /** The stop's own reason: when it changes while still stopped, the admins are told again. */
  why: string;
  /** How often an empty balance is tried again, in minutes. */
  everyMinutes?: number;
  /** A second App action cost too much, so every one of them is resting. */
  second?: boolean;
  /** The App actions resting on their own. */
  held?: { actions: string[]; all: boolean; due: boolean; times: number; waits: [number, number, number] };
}

export interface Stop extends Reading {
  title: string;
  cause: string;
  fix: string;
  after: string;
  link: StopLink | null;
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

const NAMES = {
  instant: ['Instant Apps', 'التطبيقات الفورية'],
  'instant-price': ['Instant Apps', 'التطبيقات الفورية'],
  'code-jobs': ['code jobs', 'مهام البرمجة'],
  'computer-route': ['Brick computers', 'أجهزة Brick'],
  apps: ['connected Apps', 'التطبيقات المرتبطة'],
  computers: ['Brick computers', 'أجهزة Brick'],
};

const nameOf = (key: StopKey, ar: boolean) => NAMES[key][ar ? 1 : 0];
const digits = (n: number) => n.toLocaleString('ar-SA');
const minutesWords = (minutes: number): string =>
  minutes === 1 ? 'minute' : minutes === 60 ? 'hour' : minutes >= 2880 && minutes % 1440 === 0 ? `${minutes / 1440} days` : minutes > 60 && minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} minutes`;

/** An amount of time in Arabic, in the largest whole unit. */
function arabicMinutes(minutes: number): string {
  const [amount, one, two, few, many] =
    minutes >= 1440 && minutes % 1440 === 0 ? [minutes / 1440, 'يوم', 'يومين', 'أيام', 'يومًا']
    : minutes >= 60 && minutes % 60 === 0 ? [minutes / 60, 'ساعة', 'ساعتين', 'ساعات', 'ساعة']
    : [minutes, 'دقيقة', 'دقيقتين', 'دقائق', 'دقيقة'];
  if (amount === 1) return one;
  if (amount === 2) return two;
  return `${digits(amount)} ${amount % 100 >= 3 && amount % 100 <= 10 ? few : many}`;
}

const ACTION_NAMES_AR: Record<string, string> = { EXA_SEARCH: 'بحث Exa', EXA_ANSWER: 'إجابات Exa', EXA_GET_CONTENTS_ACTION: 'قراءة صفحات Exa', TAVILY_SEARCH: 'بحث Tavily' };

/** What happens next for an action that has cost too much this many times in a row. */
function nextTries({ times, waits: [first, second, later] }: NonNullable<Reading['held']>, ar: boolean): string {
  if (ar) {
    const when = (minutes: number) => (minutes === 1440 ? 'غدًا' : `بعد ${arabicMinutes(minutes)}`);
    if (times <= 1) return `تُجرى محاولة جديدة ${when(first)}. إذا بقيت التكلفة مرتفعة، فبعد ${arabicMinutes(second)} ثم ${arabicMinutes(later)}.`;
    if (times === 2) return `تُجرى محاولة جديدة ${when(second)}. إذا بقيت التكلفة مرتفعة، فبعد ${arabicMinutes(later)}.`;
    return `تُجرى محاولة جديدة ${when(later)}.`;
  }
  const inWords = (minutes: number) => (minutes === 1440 ? 'tomorrow' : `after ${minutesWords(minutes)}`);
  // "7 days, then 30": the second unit is not said twice when it is the same
  const sameUnit = second % 1440 === 0 && later % 1440 === 0 && second >= 2880;
  if (times <= 1) return `It tries again ${inWords(first)}. Still too much? Then after ${minutesWords(second)}, then ${sameUnit ? later / 1440 : minutesWords(later)}.`;
  if (times === 2) return `It tries again ${inWords(second)}. Still too much? Then after ${sameUnit ? later / 1440 : minutesWords(later)}.`;
  return `It tries again ${inWords(later)}.`;
}

/** The card for App actions resting for having cost more than Universe charges for them. */
function heldWords(stop: Reading & { held: NonNullable<Reading['held']> }, ar: boolean): Stop {
  const { actions, all, due } = stop.held;
  const one = actions.length === 1;
  const names = actions.map((tool) => (ar ? ACTION_NAMES_AR[tool] ?? tool : instantActionName(tool))).join(ar ? ' و' : ' and ');
  const count = stop.people === 1 ? 'شخص واحد' : stop.people === 2 ? 'شخصان' : `${digits(stop.people)} ${stop.people % 100 >= 3 && stop.people % 100 <= 10 ? 'أشخاص' : 'شخصًا'}`;
  // With every action resting too, the others are not said to work
  const who = all || stop.people === 0 ? undefined
    : ar ? `${count}. يستخدم Brick خدمة أخرى مؤقتًا.`
    : stop.people === 1 ? '1 person. Their Brick uses something else for now.' : `${stop.people.toLocaleString('en')} people. Their Bricks use something else for now.`;
  return {
    ...stop,
    ...(who ? { who } : {}),
    title: ar ? `${names} ${one ? 'متوقف' : 'متوقفة'} مؤقتًا` : `${names} ${one ? 'is' : 'are'} resting`,
    cause: ar
      ? `تجاوزت التكلفة ما كان متوقعًا، فأوقف Universe ${one ? 'هذه العملية' : 'هذه العمليات'}.${all ? '' : ' بقية التطبيقات تعمل.'}`
      : `${one ? 'It' : 'They'} cost more than expected, so Universe stopped ${one ? 'it' : 'them'}.${all ? '' : ' All other Apps still work.'}`,
    fix: ar ? 'لا يلزمك إجراء أي شيء. يتحقق Universe من السعر تلقائيًا.' : 'Nothing for you to do. Universe checks the price by itself.',
    after: due ? (ar ? 'تُجرى محاولة جديدة بعد التحقق من السعر.' : 'It tries again once the price checks out.') : nextTries(stop.held, ar),
    link: null,
  };
}

/** The same reading can be sent to several people, each in their own language. */
export function localizeStop(stop: Reading, ar: boolean): Stop {
  const link = { label: ar ? 'افتح صفحة الحساب لدى الخدمة' : 'Open the service’s account page', href: 'https://dashboard.composio.dev' };
  if (stop.held) return heldWords({ ...stop, held: stop.held }, ar);
  if (stop.key === 'computer-route' && stop.windowMinutes !== undefined) {
    const window = stop.windowMinutes;
    const duration = window === 60 ? 'ساعة' : window === 1 ? 'دقيقة' : `${digits(window)} دقيقة`;
    return {
      ...stop,
      title: ar ? 'عمل الأجهزة متوقف مؤقتًا' : 'Computer work is resting',
      cause: ar ? `تعذّرت استجابة خدمة الذكاء الاصطناعي خلال آخر ${duration}. عدد المتأثرين ${digits(stop.people)}. لذلك أوقف Universe إرسال المهام إليها.` : `The AI that computer jobs run on failed for ${stop.people} people in the last ${minutesWords(window)}, so Universe stopped sending it work.`,
      fix: ar ? 'غالبًا لا يلزمك شيء. إذا استمر التوقف، تحقق من مفتاح خدمة الذكاء الاصطناعي ورصيدها.' : 'Usually nothing. If it goes on, check the AI service’s key and balance.',
      after: ar ? `يُستأنف العمل تلقائيًا عندما يقلّ عدد المتأثرين خلال آخر ${duration} عن الحد المحدد.` : `It starts by itself once fewer people have had failures in the last ${minutesWords(window)} than the limit.`,
      link: { label: ar ? 'افتح Universe AI' : 'Open Universe AI', href: '/admin/ai-providers' },
    };
  }
  const name = stop.key === 'apps' ? (ar ? 'التطبيقات' : 'Apps') : stop.key === 'code-jobs' && !ar ? 'Code jobs' : nameOf(stop.key, ar);
  if (stop.action === 'start-again') {
    return {
      ...stop,
      title: ar ? `${name} متوقفة` : `${name} are stopped`,
      cause: ar ? 'أوقفها أحدهم يدويًا.' : 'Someone stopped them by hand.',
      fix: ar ? 'لا يوجد عطل. أعد تشغيلها متى شئت.' : 'Nothing is broken. Start it when you want it back.',
      after: ar ? 'ستبقى متوقفة حتى تعيد تشغيلها.' : 'It stays stopped until you do.',
      link: null,
    };
  }
  const title = ar ? `${name} متوقفة مؤقتًا` : `${name} are resting`;
  if (stop.why === 'unreadable') {
    return {
      ...stop, title,
      cause: ar ? 'تعذّر على Universe التحقق من حالة التوقف، لذلك لن يبدأ أي عمل.' : 'Universe could not read whether they are stopped, so nothing runs.',
      fix: ar ? 'لا يلزمك إجراء أي شيء.' : 'Nothing for you to do.',
      after: ar ? 'يزول التوقف عندما تستجيب قاعدة البيانات من جديد.' : 'It clears when the database answers again.',
      link: null,
    };
  }
  if (stop.key === 'code-jobs') {
    return {
      ...stop, title,
      cause: ar ? 'استخدمت خدمة الذكاء الاصطناعي أدواتها الخاصة أثناء مهمة، وهذا غير مسموح به في Universe. لن تبدأ أي مهمة جديدة.' : 'The AI service ran tools of its own during a job, which Universe does not allow, so no new job starts.',
      fix: ar ? 'يجب أن تكفّ الخدمة عن ذلك. اسأل Brick إذا تكرر الأمر.' : 'The service has to stop doing that. Ask your Brick if it happens again.',
      after: ar ? 'يعيد Universe تجربة مهمة واحدة تلقائيًا، وتتضاعف مدة الانتظار كلما تكرر الأمر.' : 'Universe tries one job again by itself, waiting twice as long each time it happens again.',
      link: null,
    };
  }
  if (stop.why === 'provider_empty') {
    if (!stop.action) {
      return {
        ...stop, link,
        title: ar ? 'بانتظار تجربة التطبيقات الفورية من جديد' : 'Instant Apps are being tried again',
        cause: ar ? 'أفادت الخدمة بأن رصيد حسابها نفد، ولم تنجح أي عملية منذ ذلك الحين.' : 'The service they run on last said its account is out of credit, and no run has worked since.',
        fix: ar ? 'أضف رصيدًا لدى تلك الخدمة إن لم تكن قد فعلت ذلك.' : 'Add credit at that service, if you have not yet.',
        after: ar ? 'ستجري المحاولة في العملية التالية. تظهر التطبيقات على أنها تعمل بعد نجاح عملية.' : 'The next run tries it. They show as working once one does.',
      };
    }
    return {
      ...stop, title, link,
      cause: ar ? 'تقول الخدمة التي تشغّلها إن رصيد حسابها نفد.' : 'The service they run on says its account is out of credit.',
      fix: ar ? 'أضف رصيدًا لدى تلك الخدمة.' : 'Add credit at that service.',
      after: ar ? `تُجرى محاولة كل ${arabicMinutes(stop.everyMinutes ?? 5)}، ويعود العمل تلقائيًا.` : `It tries again every ${minutesWords(stop.everyMinutes ?? 5)} and starts by itself.`,
    };
  }
  if (stop.why === 'price_over_top' || stop.why === 'price_drift') {
    const drift = stop.why === 'price_drift';
    return {
      ...stop, title,
      cause: ar
        ? drift ? 'ارتفعت أسعار الخدمة فوق ما يتقاضاه Universe.' : stop.second ? 'تجاوزت عملية ثانية في التطبيقات التكلفة المتوقعة.' : 'تجاوزت تكلفة إحدى العمليات الحد الذي يسمح به Universe لها.'
        : drift ? 'The service’s prices went above what Universe charges.' : stop.second ? 'A second App action cost more than expected.' : 'A run cost more than the most Universe allows for it.',
      fix: ar ? 'يجب تحديث السعر في Universe أو أن تخفّض الخدمة سعرها.' : 'Universe needs the new price, or the service has to bring it down.',
      after: ar ? 'يقرأ Universe الأسعار من جديد تلقائيًا، ولا يستأنف العمل إلا إذا لم يكن أي سعر أعلى.' : 'It reads the prices again by itself and starts only when none is higher.',
      link: null,
    };
  }
  const failed = stop.failures;
  let cause = ar ? 'فشلت عمليات كثيرة، فأوقف Universe إرسال المهام.' : 'Too many runs failed, so Universe stopped sending work.';
  if (failed) {
    cause = ar
      ? `فشلت ${digits(failed.count)} من أصل ${digits(failed.total)} عملية. أكثر الإخفاقات كانت في ${failed.app}. أوقف Universe إرسال المهام.`
      : `${failed.count} of ${failed.total} runs failed${failed.count > 1 ? ', most of them ' : ': '}${failed.app}. Universe stopped sending work.`;
  }
  return {
    ...stop, title, cause,
    fix: ar ? 'غالبًا لا يلزمك شيء. يجب أن تستجيب الخدمة من جديد.' : 'Usually nothing: the service has to start answering again.',
    after: ar ? 'تُجرى محاولة جديدة تلقائيًا، وتطول مدة الانتظار مع كل إخفاق جديد.' : 'It tries again by itself, waiting longer each time it fails again.',
    link: null,
  };
}

async function failureCounts(pause: InstantPause): Promise<Reading['failures']> {
  const at = pause.at ? new Date(pause.at) : new Date();
  const { pauseWindowMinutes } = await getInstantLimits();
  const finishedAt = { gte: new Date(at.getTime() - pauseWindowMinutes * 60_000), lte: at };
  const valid = { finishedAt, OR: [{ reason: null }, { reason: { not: 'invalid_request' } }] };
  const [done, failed] = await Promise.all([
    prisma.instantRun.count({ where: { state: { in: ['succeeded', 'failed'] }, ...valid } }),
    prisma.instantRun.groupBy({ by: ['toolkit'], where: { state: 'failed', ...valid }, _count: { _all: true } }),
  ]);
  const count = failed.reduce((sum, row) => sum + row._count._all, 0);
  if (!count) return undefined;
  const most = failed.sort((a, b) => b._count._all - a._count._all)[0];
  return { count, total: Math.max(done, count), app: instantAppOf(most.toolkit)?.name ?? most.toolkit };
}

async function instantStop(now: Date): Promise<Reading | null> {
  const pause = await instantPauseNow(now);
  if (!pause.paused) {
    // After an empty balance, only a successful run after the restart proves the service is working again.
    if (!pause.emptySince || !pause.resumedAt) return null;
    if (await prisma.instantRun.findFirst({ where: { state: 'succeeded', finishedAt: { gte: new Date(pause.resumedAt) } }, select: { id: true } })) return null;
    return {
      key: 'instant', why: 'provider_empty', since: pause.emptySince,
      people: await peopleStopped('instant', pause.emptySince), retryAt: null, action: null,
    };
  }
  const since = pause.since ?? pause.at;
  const limits = await getInstantLimits();
  const self = pause.reason !== 'manual' && pause.reason !== 'unreadable';
  return {
    key: 'instant', why: pause.reason ?? 'unknown', since, people: await peopleStopped('instant', since),
    ...(pause.reason === 'failure_rate' ? { failures: await failureCounts(pause) } : {}),
    ...(pause.reason === 'provider_empty' ? { everyMinutes: limits.emptyRetryMinutes } : {}),
    ...(pause.reason === 'price_over_top' && Object.keys(await heldInstantTools(now)).length > 1 ? { second: true } : {}),
    retryAt: self ? instantRetryAt(pause, limits) : null, action: pause.reason === 'unreadable' ? null : pause.reason === 'manual' ? 'start-again' : 'try-again',
  };
}

/** App actions resting for having cost more than Universe charges for them (lib/instant/held). */
async function heldToolStop(now: Date): Promise<Reading | null> {
  const held = await heldInstantTools(now);
  const actions = Object.keys(held).sort();
  if (actions.length === 0) return null;
  const limits = await getInstantLimits();
  const since = new Date(Math.min(...actions.map((tool) => Date.parse(held[tool].at)))).toISOString();
  // The one that comes back first says when
  const dueAt = (tool: string) => Date.parse(held[tool].at) + heldWaitMinutes(held[tool].times, limits) * 60_000;
  const next = [...actions].sort((a, b) => dueAt(a) - dueAt(b))[0];
  const due = now.getTime() >= dueAt(next);
  return {
    key: 'instant-price',
    why: actions.map((tool) => `${tool}:${held[tool].times}`).join(','),
    since,
    people: await peopleStopped('instant-price', since),
    held: { actions, all: (await getInstantPause()).paused, due, times: held[next].times, waits: [limits.heldFirstMinutes, limits.heldSecondMinutes, limits.heldLaterMinutes] },
    ...(!due && heldWaitMinutes(held[next].times, limits) === 1440 ? { tomorrowAt: new Date(dueAt(next)).toISOString() } : {}),
    retryAt: null,
    action: null,
  };
}

async function codeJobStop(now: Date): Promise<Reading | null> {
  const pause = await codeJobPauseNow(now, await getCodeJobPause());
  if (!pause.paused) return null;
  return {
    key: 'code-jobs', why: pause.reason ?? 'unknown', since: pause.at, people: await peopleStopped('code-jobs', pause.at),
    retryAt: await codeJobRetryAt(pause, await getInstantLimits()), action: pause.reason === 'unreadable' ? null : pause.reason === 'manual' ? 'start-again' : 'try-again',
  };
}

async function computerRouteStop(now: Date): Promise<Reading | null> {
  if (!getComputerProvider()) return null;
  const overview = await giveBackOverview(now);
  const stopped = overview.routes.filter((route) => route.paused);
  if (stopped.length === 0) return null;
  return {
    key: 'computer-route', why: 'failing', since: null, people: Math.max(...stopped.map((route) => route.failedPeople)),
    windowMinutes: (await getInstantLimits()).pauseWindowMinutes, retryAt: null, action: null,
  };
}

async function appsStop(): Promise<Reading | null> {
  const pause = await getCapabilityPause('apps');
  if (!pause.paused) return null;
  return {
    key: 'apps', why: pause.reason ?? 'manual', since: pause.at, people: await peopleStopped('apps', pause.at),
    retryAt: null, action: pause.reason === 'unreadable' ? null : 'start-again',
  };
}

async function computersStop(): Promise<Reading | null> {
  const [pause, winding] = await Promise.all([getCapabilityPause('computers'), isWindingDown()]);
  if (!pause.paused && !winding) return null;
  const since = pause.at ?? (await windingDownSince());
  const jobsWaiting = await prisma.computerJob.count({ where: { status: 'queued', OR: [{ queuedFor: null }, { queuedFor: { not: 'paused' } }] } });
  return {
    key: 'computers', why: pause.reason ?? 'manual', since, people: await peopleStopped('computers', since),
    retryAt: null, action: pause.reason === 'unreadable' ? null : 'start-again', jobsWaiting,
  };
}

const SOURCES: { key: StopKey; read: (now: Date) => Promise<Reading | null> }[] = [
  { key: 'instant', read: instantStop },
  { key: 'instant-price', read: heldToolStop },
  { key: 'code-jobs', read: codeJobStop },
  { key: 'computer-route', read: computerRouteStop },
  { key: 'apps', read: appsStop },
  { key: 'computers', read: computersStop },
];

/** A source that cannot be read fails the whole read, so nothing is announced on a guess. */
export async function readStops(now: Date = new Date()): Promise<Stop[]> {
  const stops = await Promise.all(SOURCES.map((source) => source.read(now)));
  return stops.filter((stop): stop is Reading => stop !== null).map((stop) => localizeStop(stop, false));
}

const CHECKED_AT_KEY = 'status-checked-at';

/**
 * What the Status page shows. A check that cannot be read is named as missing, so the page says it is incomplete instead of
 * guessing, and says when every check last answered.
 */
export async function readOverview(now: Date = new Date(), today: Date | null = null, ar = false): Promise<Overview> {
  const results = await Promise.allSettled(SOURCES.map((source) => source.read(now)));
  const stops: Stop[] = [];
  const missing = new Set<string>();
  const failed = (name: string, error: unknown) => {
    missing.add(name);
    Sentry.captureException(error, { tags: { area: 'stops' } });
    console.error(`[Stops] Could not check ${name}:`, error instanceof Error ? error.message : 'unknown');
  };
  results.forEach((result, i) => {
    if (result.status === 'rejected') failed(nameOf(SOURCES[i].key, ar), result.reason);
    else if (result.value) stops.push(localizeStop(result.value, ar));
  });

  const set = [getComputerProvider() ? nameOf('computers', ar) : null, getAdapter()?.instant ? nameOf('instant', ar) : null].filter((name): name is string => name !== null);
  // A stop of anything else is named too, so the line under the title covers every card
  const checked = [...new Set([...set, ...stops.map((stop) => nameOf(stop.key, ar))])];

  let working: Working[] = [];
  try {
    // Nothing that could not be checked gets a line
    working = (await readWorking(stops, now, today, ar)).filter((row) => !missing.has(row.name));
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
export async function readWorking(stops: Stop[], now: Date = new Date(), today: Date | null = null, ar = false): Promise<Working[]> {
  // The viewer's own "today" when it is one, else the last 24 hours
  const sinceTheirs = today !== null && today.getTime() <= now.getTime() && now.getTime() - today.getTime() <= 26 * 60 * 60_000;
  const day = { gte: sinceTheirs ? today : new Date(now.getTime() - 24 * 60 * 60_000) };
  const period = ar ? (sinceTheirs ? 'اليوم' : 'خلال آخر ٢٤ ساعة') : (sinceTheirs ? 'today' : 'in the last 24 hours');
  const stopped = new Set(stops.map((stop) => stop.key));
  const rows: Working[] = [];
  if (getComputerProvider() && !stopped.has('computers') && !stopped.has('computer-route')) {
    const on = await prisma.brickComputer.count({ where: { machine: { in: ['waking', 'working', 'restoring'] } } });
    rows.push({ key: 'computers', name: nameOf('computers', ar), detail: ar ? (on === 0 ? 'لا توجد أجهزة مشغّلة' : `عدد الأجهزة المشغّلة الآن ${digits(on)}`) : on === 0 ? 'None are on' : `${on} ${on === 1 ? 'is' : 'are'} on`, proven: on > 0 });
  }
  if (getAdapter()?.instant && !stopped.has('instant')) {
    // Every run that went out is counted, worked or not, so a card about today's run never sits above "no runs". Only one that worked proves it.
    const pause = await getInstantPause();
    const proofFrom = pause.resumedAt ? new Date(Math.max(day.gte.getTime(), Date.parse(pause.resumedAt))) : day.gte;
    const [runs, worked] = await Promise.all([
      prisma.instantRun.count({ where: { OR: [{ sentAt: day }, { state: 'succeeded', finishedAt: day }] } }),
      prisma.instantRun.count({ where: { state: 'succeeded', finishedAt: { gte: proofFrom } } }),
    ]);
    rows.push({ key: 'instant', name: nameOf('instant', ar), detail: ar ? (runs === 0 ? `لا عمليات ${period}` : `عدد العمليات ${period} ${digits(runs)}`) : runs === 0 ? `No runs ${period}` : `${count(runs, 'run')} ${period}`, proven: worked > 0 });
  }
  return rows;
}

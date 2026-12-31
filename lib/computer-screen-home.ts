/**
 * What the Home page on a Brick's computer shows (the approved first-screen plan, 5 Dec 2026): the job's name, whether it is working, waiting for the person or done, how long it has
 * worked and the step it is on. The page itself is a file in the image (lib/agent37/home-page.ts) and reads ONE small file Orbit writes on the machine, `~/.universe/screen/now.js`, every 3 seconds.
 *
 * Rules this keeps:
 *  - It is written as the computer's own user (the same user the agent is), never as root: Orbit never writes into the agent's folder with more rights than the agent has.
 *  - Only an awake machine is written to (a command to a sleeping machine would wake it): one a job holds, and, when its owner changes language, an awake one with no job. The last write of a job is made
 *    by the clean-up that already runs on the machine after it.
 *  - Everything in the file is plain text from fields Orbit already cleaned (the step is the same cleaned label the bar shows); the page sets all of it as text, never as markup.
 *  - It is best effort and never throws: a write that fails is logged and nothing else changes. The page keeps its last good status (or Ready).
 *  - No money, no consent and no permission is read or written here. The machine's size is the fixed shape every Brick computer is made with.
 */
import { prisma } from '@/lib/db';
import { cleanStepLabel } from '@/lib/computer-redact';
import { getComputerProvider } from '@/lib/computer-provider';
import { BRICK_SHAPE } from '@/lib/agent37/rates';
import { HOME_STATUS_FILE, HOME_STATUS_FOLDER } from '@/lib/agent37/home-page';
import { LANGUAGE_KEY } from '@/lib/user-preferences';
import { reportFailure } from '@/lib/report-failure';

export type HomeState = 'ready' | 'working' | 'waiting' | 'done';

/** What the page reads: `window.UNIVERSE_NOW`. Every text is cut to what the page shows. */
export interface HomeStatus {
  state: HomeState;
  /** The Brick's name; the page says "<name>'s computer". */
  name: string | null;
  /** The job's own title, in the person's words. */
  title: string | null;
  /** The step in hand, or what the job waits for. */
  step: string | null;
  /** When the job began, in seconds, for the clock: only while it works. */
  since: number | null;
  spec: { cpu: number; memoryGb: number; diskGb: number } | null;
  /** When this was written, in seconds. */
  at: number;
  /** Set when the Brick's owner plays in Arabic: the page then reads right to left. Every other language reads the page in English. */
  lang?: 'ar';
}

const NAME_MAX = 40;
const TITLE_MAX = 120;
const STEP_MAX = 140;

const WAITING_WORDS: Record<string, string> = {
  details: 'Waiting for your details',
  signin: 'Waiting for you to sign in',
  upload: 'Waiting for your upload',
  pay: 'Waiting for you to pay',
  submit: 'Waiting for you to submit',
  answer: 'Waiting for your answer',
};

const WAITING_WORDS_AR: Record<string, string> = {
  details: 'بانتظار بياناتك',
  signin: 'بانتظار أن تسجّل الدخول',
  upload: 'بانتظار أن ترفع الملف',
  pay: 'بانتظار أن تدفع',
  submit: 'بانتظار أن ترسل',
  answer: 'بانتظار ردك',
};

/** What a waiting job waits for, in the page's language. */
const waitingLine = (waitingFor: string | null, arabic: boolean): string =>
  arabic ? (WAITING_WORDS_AR[waitingFor ?? ''] ?? 'بانتظارك') : (WAITING_WORDS[waitingFor ?? ''] ?? 'Waiting for you');

const clip = (text: string | null | undefined, max: number): string | null => {
  const one = (text ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!one) return null;
  const letters = Array.from(one);
  return letters.length > max ? `${letters.slice(0, max - 1).join('').trimEnd()}…` : one;
};

export interface HomeJob {
  title: string;
  status: string;
  stepDone: number;
  stepTotal: number | null;
  stepLabel: string | null;
  waitingFor: string | null;
  startedAt: Date | null;
}

/** The step line while a job works: the cleaned step it reported, with where it is in the task when it said how many there are. Null when it has said nothing. */
function stepLine(job: HomeJob, arabic: boolean): string | null {
  const label = cleanStepLabel(job.stepLabel);
  if (!label) return null;
  if (!job.stepTotal || job.stepDone <= 0) return label;
  const done = Math.min(job.stepDone, job.stepTotal);
  return `${label} · ${arabic ? `الخطوة ${done} من ${job.stepTotal}` : `step ${done} of ${job.stepTotal}`}`;
}

/** The status for a Brick: the job that holds its computer (working or waiting), else the one that just finished well, else Ready. Pure: the caller reads the rows. */
export function homeStatusOf(input: { name: string | null; holding: HomeJob | null; last: HomeJob | null; now?: Date; language?: unknown }): HomeStatus {
  const now = input.now ?? new Date();
  const spec = { cpu: BRICK_SHAPE.cpu, memoryGb: BRICK_SHAPE.memory, diskGb: BRICK_SHAPE.disk };
  const arabic = typeof input.language === 'string' && /^ar(-|$)/i.test(input.language);
  const base = { name: clip(input.name, NAME_MAX), spec, at: Math.floor(now.getTime() / 1000), ...(arabic ? { lang: 'ar' as const } : {}) };
  const job = input.holding;
  if (job && (job.status === 'running' || job.status === 'waiting')) {
    const waiting = job.status === 'waiting';
    return {
      ...base,
      state: waiting ? 'waiting' : 'working',
      title: clip(job.title, TITLE_MAX),
      step: waiting ? waitingLine(job.waitingFor, arabic) : clip(stepLine(job, arabic), STEP_MAX),
      since: !waiting && job.startedAt ? Math.floor(job.startedAt.getTime() / 1000) : null,
    };
  }
  if (input.last && input.last.status === 'done') return { ...base, state: 'done', title: clip(input.last.title, TITLE_MAX), step: null, since: null };
  return { ...base, state: 'ready', title: null, step: null, since: null };
}

/** The file the page reads. JSON is a JavaScript value, with the one character that could close a script written out. */
export function homeStatusFile(status: HomeStatus): string {
  return `window.UNIVERSE_NOW = ${JSON.stringify(status).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')};\n`;
}

/**
 * Whether the computer can draw Arabic. A computer behind the image (one that holds software or files of its own is never moved to the new one) may have no font for it,
 * and would show an Arabic page as empty boxes: such a computer is given the English page, which it can read out.
 */
const ARABIC_FONT_CHECK = '[ -e /usr/share/fonts/truetype/noto/NotoSansArabic-Regular.ttf ] || [ -e /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf ] || fc-list :lang=ar 2>/dev/null | grep -q .';

/**
 * The command that writes it: the text travels as base64 (no quoting of the person's words in a shell), is written beside the file and moved over it in one step, so the
 * page never reads half a file. It runs as the computer's own user. With `english` beside an Arabic status, the computer itself picks: Arabic where it has a font for it.
 */
export function homeWriteCommand(status: HomeStatus, english?: HomeStatus, fontCheck: string = ARABIC_FONT_CHECK): string {
  const encode = (one: HomeStatus) => Buffer.from(homeStatusFile(one), 'utf8').toString('base64');
  const dir = `"\${HOME:-/home/node}/${HOME_STATUS_FOLDER}"`;
  const write = status.lang === 'ar' && english ? `if ${fontCheck}; then printf %s '${encode(status)}'; else printf %s '${encode(english)}'; fi` : `printf %s '${encode(status)}'`;
  return `d=${dir}; mkdir -p "$d" && ${write} | base64 -d > "$d/${HOME_STATUS_FILE}.new" && mv -f "$d/${HOME_STATUS_FILE}.new" "$d/${HOME_STATUS_FILE}"`;
}

const WRITE_TIMEOUT_MS = 15_000;

/** A step that only moves the line the page shows is written at most this often; the last one is always written once the time has passed. */
export const QUIET_WRITE_MS = 10_000;

const lastWriteAt = new Map<string, number>();
const trailing = new Map<string, ReturnType<typeof setTimeout>>();
const inFlight = new Set<string>();
/** Computers whose take-over fence is running in this process: nothing is written to them meanwhile (a status write is a command the fence would stop or count as left running). */
const held = new Map<string, number>();
const waiters = new Map<string, Array<() => void>>();
/** Computers where a clean-up's final write was asked for and could not be made (a fence held writes off, or the machine was changing hands): it is made as soon as the hands have changed, never left behind. */
const pendingFinal = new Set<string>();
/** Final writes that are waiting for a write that runs: while one waits, no ordinary replay starts after that write, so the final one is next. Counted, so two clean-ups at once are both honoured. */
const finalWaiting = new Map<string, number>();
/** How many times the hands have changed on a computer (counted by `showAfterHandsChanged`): a final write that was refused while the hands changed during its own read is made again */
const handsChanges = new Map<string, number>();
/** What was asked while a write ran: it is asked again after, with the strongest of what was asked (a clean-up's final write is never lost to a step's quiet one). */
const dirty = new Map<string, ShowOptions>();

/** For tests: forget what was written and cancel what waits. */
export function resetScreenHomeForTests(): void {
  lastWriteAt.clear();
  for (const timer of trailing.values()) clearTimeout(timer);
  trailing.clear();
  inFlight.clear();
  dirty.clear();
  held.clear();
  waiters.clear();
  looking.clear();
  pendingFinal.clear();
  finalWaiting.clear();
  handsChanges.clear();
}

/** The take-over fence is about to run on this computer: no status write starts until the returned function is called. Counted, so two fences at once hold it until both are done. */
export function holdScreenWrites(botId: string): () => void {
  held.set(botId, (held.get(botId) ?? 0) + 1);
  const timer = trailing.get(botId);
  if (timer) {
    clearTimeout(timer);
    trailing.delete(botId);
  }
  dirty.delete(botId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (held.get(botId) ?? 1) - 1;
    if (left > 0) held.set(botId, left);
    else held.delete(botId);
  };
}

/** The looks the Brick is taking at its computer right now (lib/computer-look.ts), by Brick: each is a command of its own, so the fence waits for them as it waits for a status write. */
interface Look {
  done: Promise<unknown>;
  /** Set once a rest has stopped waiting for this look: it may send nothing from then on. */
  given: boolean;
}
const looking = new Map<string, Set<Look>>();

/** Runs one read-only command beside the job that holds the computer. Null when the take-over fence is running (or about to): nothing is sent then. `run` asks `stillOn` right before it sends. */
export async function readBesideJob<T>(botId: string, run: (stillOn: () => boolean) => Promise<T>): Promise<T | null> {
  if (held.has(botId)) return null;
  const look: Look = { done: Promise.resolve(), given: false };
  const reading = run(() => !look.given);
  look.done = reading;
  const set = looking.get(botId) ?? new Set<Look>();
  set.add(look);
  looking.set(botId, set);
  try {
    return await reading;
  } finally {
    set.delete(look);
    if (set.size === 0 && looking.get(botId) === set) looking.delete(botId);
  }
}

/** Waits until the looks at this computer that are running now have ended (at most `maxMs`): a rest sent under one could be woken again by it. One that has not ended by then is told to send nothing. */
export async function untilLooked(botId: string, maxMs: number = WRITE_TIMEOUT_MS + 5_000): Promise<void> {
  const reads = [...(looking.get(botId) ?? [])];
  if (reads.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ended = false;
  await Promise.race([
    Promise.allSettled(reads.map((look) => look.done)).then(() => { ended = true; }),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, maxMs); timer.unref?.(); }),
  ]);
  clearTimeout(timer);
  if (!ended) for (const look of reads) look.given = true;
}

/** Waits until a status write that is running on this computer has ended, and any look at it (at most `maxMs`: a command that hangs is not waited for for ever). */
export async function untilScreenWritten(botId: string, maxMs: number = WRITE_TIMEOUT_MS + 5_000): Promise<void> {
  // One limit for both waits
  const until = Date.now() + maxMs;
  await untilLooked(botId, maxMs);
  if (!inFlight.has(botId)) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, until - Date.now()));
    timer.unref?.();
    const list = waiters.get(botId) ?? [];
    list.push(() => {
      clearTimeout(timer);
      resolve();
    });
    waiters.set(botId, list);
  });
}

export interface ShowOptions {
  /** Only the step moved: written at most once in `QUIET_WRITE_MS`, the latest one last. */
  quiet?: boolean;
  /** Written even though no job holds the machine: the clean-up after the last job (which is on it already), and a change of language on an awake one. */
  final?: boolean;
}

/**
 * Puts a Brick's computer's current state on its Home page. Reads the rows itself, so what is written is what is true when it runs. Answers whether a write reached the
 * machine. Never throws.
 */
export async function showOnScreen(botId: string, options: ShowOptions = {}): Promise<boolean> {
  try {
    if (options.quiet) {
      const wait = (lastWriteAt.get(botId) ?? 0) + QUIET_WRITE_MS - Date.now();
      if (wait > 0) {
        if (!trailing.has(botId)) {
          const timer = setTimeout(() => {
            trailing.delete(botId);
            void showOnScreen(botId, { quiet: true });
          }, wait);
          timer.unref?.();
          trailing.set(botId, timer);
        }
        return false;
      }
    }
    // The take-over fence is running here: a command of ours would be stopped by it or counted as left running. A final write that is turned away is kept for after (the hands have changed by then)
    if (held.has(botId)) {
      if (options.final) pendingFinal.add(botId);
      return false;
    }
    // The clean-up after the last job asks for its write and goes on to let the machine rest: it waits for a write that is running (a step's), so its own is made while the machine is still awake and is
    // never left to a re-run that would find the machine resting (Sentry on #1076). It has priority over ordinary replays queued behind that write (they would start another write before it
    // could resume, and two healthy writes would use up its waiting); its wait ends at a time limit, a write that hangs is not waited for for ever, and it is then asked again like any other
    if (options.final) {
      const until = Date.now() + 2 * (WRITE_TIMEOUT_MS + 5_000);
      finalWaiting.set(botId, (finalWaiting.get(botId) ?? 0) + 1);
      try {
        while (inFlight.has(botId) && Date.now() < until) await untilScreenWritten(botId, Math.max(1, until - Date.now()));
      } finally {
        const left = (finalWaiting.get(botId) ?? 1) - 1;
        if (left > 0) finalWaiting.set(botId, left);
        else finalWaiting.delete(botId);
      }
      if (held.has(botId)) {
        pendingFinal.add(botId);
        return false;
      }
    }
    // One write at a time for a machine: a second ask that comes meanwhile is answered by one more write after this one, so an older state never lands over a newer one
    if (inFlight.has(botId)) {
      const earlier = dirty.get(botId);
      dirty.set(botId, { quiet: (earlier?.quiet ?? true) && options.quiet === true, final: earlier?.final === true || options.final === true });
      return false;
    }
    inFlight.add(botId);
    const changesAtStart = handsChanges.get(botId) ?? 0;
    let wrote = false;
    try {
      lastWriteAt.set(botId, Date.now());
      // A write that fails is logged here, not thrown past the ask that queued meanwhile: that one still gets its own try below
      wrote = await writeOnce(botId, options.final === true).catch((error: unknown) => {
        console.error('[Computer] Could not update the Home page on a computer:', error instanceof Error ? error.message : 'unknown');
        reportFailure('lib/computer-screen-home', '[Computer] Could not update the Home page on a computer', error);
        return false;
      });
    } finally {
      inFlight.delete(botId);
      for (const wake of waiters.get(botId) ?? []) wake();
      waiters.delete(botId);
    }
    // What this final write owes is booked before anything is replayed: a final write that did not land is kept for the next change of hands, whether or not a replay follows it (CodeRabbit on #1083)
    if (options.final && !wrote) {
      pendingFinal.add(botId);
      // The hands changed while this write was reading (the change was announced before this refusal was recorded, so the announcement found nothing kept): the final write is made again now, and it carries what was queued
      if ((handsChanges.get(botId) ?? 0) !== changesAtStart && !held.has(botId)) {
        pendingFinal.delete(botId);
        dirty.delete(botId);
        return await showOnScreen(botId, { final: true });
      }
    } else if (options.final) pendingFinal.delete(botId);
    // A final write that is waiting for this one goes next, and takes what was queued with it (it reads the rows itself); the queue is replayed after ITS write
    const again = finalWaiting.has(botId) ? undefined : dirty.get(botId);
    if (again) {
      dirty.delete(botId);
      return (await showOnScreen(botId, again)) || wrote;
    }
    return wrote;
  } catch (error) {
    console.error('[Computer] Could not update the Home page on a computer:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/computer-screen-home', '[Computer] Could not update the Home page on a computer', error);
    return false;
  }
}

/**
 * The hands have changed on this computer (the take over reached the person, or a hand back gave control to Brick): Home gets what is true now, and a final write that a fence turned away
 * is made as the final one. Not called from the fence's own hold release: a write is refused while the control state still says `fencing`, and the release comes before it moves on.
 */
export function showAfterHandsChanged(botId: string): void {
  handsChanges.set(botId, (handsChanges.get(botId) ?? 0) + 1);
  void showOnScreen(botId, pendingFinal.delete(botId) ? { final: true } : {});
}

/** The person changed their language: the Home page of each of their computers that is awake is written again, one with no job too. Never throws. */
export async function showOwnersScreens(ownerId: string): Promise<void> {
  try {
    const awake = await prisma.brickComputer.findMany({ where: { machine: 'working', bot: { ownerId } }, select: { botId: true } });
    for (const one of awake) await showOnScreen(one.botId, { final: true });
  } catch (error) {
    console.error('[Computer] Could not update a person’s Home pages:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/computer-screen-home', '[Computer] Could not update a person’s Home pages', error);
  }
}

/** `showOnScreen` for the Brick a job belongs to. */
export async function showJobOnScreen(jobId: string, options: ShowOptions = {}): Promise<boolean> {
  try {
    const job = await prisma.computerJob.findUnique({ where: { id: jobId }, select: { botId: true } });
    return job ? await showOnScreen(job.botId, options) : false;
  } catch (error) {
    console.error('[Computer] Could not find the computer to update its Home page:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/computer-screen-home', '[Computer] Could not find the computer to update its Home page', error);
    return false;
  }
}

const jobSelect = { title: true, status: true, stepDone: true, stepTotal: true, stepLabel: true, waitingFor: true, startedAt: true } as const;

async function writeOnce(botId: string, final: boolean): Promise<boolean> {
  const row = await prisma.brickComputer.findUnique({ where: { botId }, select: { machine: true, provider: true, providerRef: true, controlState: true } });
  const provider = getComputerProvider();
  // Only a machine that is awake and is the one this server holds: a command would wake any other
  if (!row || !provider || row.provider !== provider.kind || !row.providerRef || row.machine !== 'working') return false;
  // Not while the machine is changing hands: the take over and the hand back run the fence, and a command of ours that overlapped a try would be stopped or counted as left running (the same rule as the keep-awake no-op)
  if (row.controlState === 'fencing' || row.controlState === 'returning') return false;
  const [bot, holding] = await Promise.all([
    prisma.bot.findUnique({ where: { id: botId }, select: { name: true, owner: { select: { preferences: { where: { key: LANGUAGE_KEY }, select: { value: true } } } } } }),
    prisma.computerJob.findFirst({ where: { botId, status: { in: ['running', 'waiting'] } }, orderBy: [{ writes: 'desc' }, { createdAt: 'asc' }], select: jobSelect }),
  ]);
  // Nobody holds the machine: only a final write is made then (the clean-up that closes the last job out, which is already on the machine, and a change of language)
  if (!holding && !final) return false;
  const last = holding ? null : await prisma.computerJob.findFirst({ where: { botId, endedAt: { not: null } }, orderBy: [{ endedAt: 'desc' }, { id: 'desc' }], select: jobSelect });
  const facts = { name: bot?.name ?? null, holding, last, now: new Date() };
  const status = homeStatusOf({ ...facts, language: bot?.owner?.preferences[0]?.value });
  // With no job holding it, the machine may have been sent to rest since it was looked at: a command would wake it
  if (!holding && (await prisma.brickComputer.findUnique({ where: { botId }, select: { machine: true } }))?.machine !== 'working') return false;
  // The take-over fence may have started while the rows were read (it waits for a write that runs at most so long): a command begun now would overlap its tries
  if (held.has(botId)) return false;
  const done = await provider.exec(row.providerRef, homeWriteCommand(status, status.lang ? homeStatusOf(facts) : undefined), { timeoutMs: WRITE_TIMEOUT_MS });
  if (done.exitCode !== 0) {
    console.error('[Computer] The Home page status was not written on a computer');
    reportFailure('lib/computer-screen-home', 'The Home page status was not written on a computer');
    return false;
  }
  return true;
}

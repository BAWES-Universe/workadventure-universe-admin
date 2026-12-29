/**
 * A Brick's look at its own computer (Khalid, 23 Dec: the computer is the Brick's, so it answers anything about what is on it and how it runs; D3 of 4 Nov: the computer
 * is where the Brick's work lives). Until this, a Brick was told only its jobs' titles, states and the names of files a finished job made, so asked whether its
 * computer had a file it could only guess from a step's words.
 *
 * Two sources, and the answer says which:
 *  - **now**: only while a job holds the computer awake, a fixed read-only program (lib/computer-look-script.ts) lists, reads and searches the home folder and says what
 *    is installed and running. It never wakes, makes or changes a computer, never runs a command anyone asked for, and never reads while control is changing hands.
 *  - **the record**: what Orbit kept. A computer changes only while a job holds it, and each job's end takes its list of files and its inventory, so a sleeping computer
 *    is still answered for, with the jobs (what was asked, the steps, the files given and made, the sites opened, what went out).
 *
 * Only the Brick's owner, and only their own jobs. No price and nothing about their month. Text read off the computer has lines with passwords or keys left out.
 * A file that mentions a password or key is not read or quoted until the person says yes on a card (Khalid, 26 Dec): the look answers `closed`, and the game
 * sends the yes back as `allow` for that one answer.
 */
import { prisma } from '@/lib/db';
import { brickOf, providerFor } from '@/lib/computer';
import { readFilesList } from '@/lib/computer-files';
import { CLOSED_FILES_MAX, inventoryFrom, keptInventory, lookCommand, parseLookAnswer, type ClosedFile, type Inventory, type LookAsk } from '@/lib/computer-look-script';
import { redactFileText } from '@/lib/computer-redact';
import { effectsOf, endingFacts, fileNameOf, filesMadeBy, type ReportEffect } from '@/lib/computer-report';
import { handedPathsOf } from '@/lib/computer-file-cards';
import { LONGEST_COMMAND_MS, underLookLock } from '@/lib/computer-look-lock';
import { readBesideJob } from '@/lib/computer-screen-home';
import { stepsOf } from '@/lib/computer-job-steps';
import { BRICK_SHAPE } from '@/lib/agent37/rates';
import { reportFailure } from '@/lib/report-failure';

export const LOOK_VIEWS = ['overview', 'files', 'read', 'search', 'jobs'] as const;
export type LookView = (typeof LOOK_VIEWS)[number];

export interface LookInput {
  view: LookView;
  /** A folder (files, search) or a file (read), from the home folder. */
  path?: string;
  /** Words in a file's name (files), in a file (search), or in a job's title (jobs). */
  query?: string;
  /** Where to read on from, for a long file. */
  offset?: number;
  /** Files that mention a password which the person said yes to reading, for this answer, each as it was then. */
  allow?: ClosedFile[];
}

/** Why the computer was not looked at just now: it is asleep, control is changing hands, it did not answer, or it was looked at too often in the last minute. */
/** `person_has_it`: a person has taken control of the computer, so what is on it now is theirs to see. */
export type NotNow = 'asleep' | 'changing_hands' | 'person_has_it' | 'unreachable' | 'too_many';

export interface LookedFile {
  path: string;
  bytes: number;
  modifiedAt: string;
  /** How long it plays, for sound and video. */
  seconds?: number;
}

export interface LookedFiles {
  source: 'now' | 'last_job' | 'none';
  listedAt: string | null;
  items: LookedFile[];
  count: number;
  more: boolean;
}

export interface LookedJob {
  title: string;
  status: string;
  queuedFor: string | null;
  waitingFor: string | null;
  endedBy: string | null;
  askedAt: Date;
  startedAt: Date | null;
  endedAt: Date | null;
  /** The files the person gave it, by name, and how each copy stands (copied: on the computer now; removed: taken off when the job ended; failed; pending). */
  given: { name: string; state: string; bytes: number }[];
  made: string[];
  /** Only for a job that is looked at in full (view `jobs`). */
  details?: {
    /** What was asked in more words than the title: kept only while the job is not over. */
    asked: string | null;
    why: string | null;
    steps: string[];
    /** How many messages the person sent the job while it worked. Their words are not repeated: one can be a code or a password. */
    messages: number;
    pages: { site: string; page: string; times: number; failed: boolean; by: string }[];
    sent: { site: string; page: string; times: number; by: string }[];
    wentOut: ReportEffect[];
  };
}

export interface Look {
  mine: true;
  computer: { has: boolean; on: boolean; state: string; madeAt: Date | null; lastWorkedAt: Date | null; savedCopyAt: Date | null };
  /** How it runs, in plain sentences that are true of every Brick computer. */
  how: string[];
  /** True when the computer itself was looked at just now. */
  now: boolean;
  notNow: NotNow | null;
  inventory?: Inventory | null;
  /** True when `inventory` was read from the computer just now; otherwise it is the one kept from a job, dated by its `takenAt`. */
  inventoryNow?: boolean;
  files?: LookedFiles;
  /** `needsYes`: it mentions a password, so it stays closed until the person says yes (it is in `closed`). `tooBig`: too large to check, so it stays closed. */
  file?: { path: string; missing?: boolean; folder?: boolean; binary?: boolean; withheld?: boolean; needsYes?: boolean; tooBig?: boolean; bytes?: number; modifiedAt?: string; seconds?: number; sha256?: string; text?: string; offset?: number; next?: number | null };
  /** Files left closed because they mention a password, named by path and fingerprint: what a yes would open. */
  closed?: ClosedFile[];
  matches?: { path: string; line: number; text: string }[];
  matchesMore?: boolean;
  jobs?: LookedJob[];
  /** How many jobs there are on record for this person, when more than are listed. */
  jobsOnRecord?: number;
}

const HOW: string[] = [
  `It is the Brick's own computer, not shared: Linux with a Chromium browser, ${BRICK_SHAPE.cpu} processors, ${BRICK_SHAPE.memory} GB of memory and ${BRICK_SHAPE.disk} GB of disk.`,
  'Work on it runs as jobs. It sleeps when no job holds it and wakes for the next one; the files in its home folder stay.',
  'Left unused for a long time it is packed away and brought back when it is next needed, which takes longer. Its files are kept.',
  'What its browser was signed in to is cleared when a job ends. The person can watch a job and take over the screen.',
];

const LOOK_TIMEOUT_MS = LONGEST_COMMAND_MS;
const AWAKE_TIMEOUT_MS = 5_000;
const HOLDING = ['running', 'waiting'];
const JOBS_LOOKED = 40;
const JOBS_LISTED = 12;
const JOBS_IN_FULL = 3;
const OVERVIEW_FILES = 20;
const FILES_SHOWN = 200;
const STEPS_MAX = 30;
const PAGES_MAX = 30;

/** A look uses the computer the person's job runs on: one at a time for a Brick, and no more than this many a minute (past it, the record answers). */
export const LOOKS_A_MINUTE = 30;
const lookTimes = new Map<string, number[]>();
const lookLine = new Map<string, Promise<unknown>>();

function oneAtATime<T>(botId: string, run: () => Promise<T>): Promise<T> {
  const next = (lookLine.get(botId) ?? Promise.resolve()).then(run, run);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  lookLine.set(botId, settled);
  void settled.then(() => {
    if (lookLine.get(botId) === settled) lookLine.delete(botId);
  });
  return next;
}

function withinLimit(botId: string, now: number = Date.now()): boolean {
  const recent = (lookTimes.get(botId) ?? []).filter((at) => now - at < 60_000);
  const allowed = recent.length < LOOKS_A_MINUTE;
  if (allowed) recent.push(now);
  lookTimes.set(botId, recent);
  return allowed;
}

/** For tests. */
export function resetLooksForTests(): void {
  lookTimes.clear();
  lookLine.clear();
}

const notTheBricks = (controlState: string): NotNow => (controlState === 'human_ready' ? 'person_has_it' : 'changing_hands');

/** Runs one look on the computer itself, only while a job holds it awake. */
function lookNow(botId: string, ask: LookAsk): Promise<Record<string, unknown> | NotNow> {
  return oneAtATime(botId, async () => (withinLimit(botId) ? lookOnce(botId, ask) : 'too_many'));
}

async function lookOnce(botId: string, ask: LookAsk): Promise<Record<string, unknown> | NotNow> {
  const row = await prisma.brickComputer.findUnique({ where: { botId } });
  const provider = providerFor(row);
  if (!row?.providerRef || !provider || !row.enabled || row.machine !== 'working') return 'asleep';
  // Only while the Brick has it: what a person does on their turn is not read, and nothing runs while it changes hands
  if (row.controlState !== 'agent') return notTheBricks(row.controlState);
  const ref = row.providerRef;
  // Only beside a job: with none the computer is about to rest, and a command would wake it again
  if ((await prisma.computerJob.count({ where: { botId, status: { in: HOLDING } } })) === 0) return 'asleep';
  try {
    // A command wakes a sleeping machine, so the provider is asked first (this never wakes one)
    const awake = provider.awakeOnce ? await provider.awakeOnce(ref, AWAKE_TIMEOUT_MS) : await provider.awake(ref);
    if (!awake) return 'asleep';
    let gone: NotNow | null = null;
    const done = await readBesideJob(botId, (stillOn) =>
      // Marked as a look, which a rest or a take-over waits for on whichever server it runs
      underLookLock(botId, async (inTime) => {
        // Read again right before the command: the job may have ended, the machine gone to rest or control started to move while the provider was asked
        const [still, holding] = await Promise.all([
          prisma.brickComputer.findUnique({ where: { botId } }),
          prisma.computerJob.count({ where: { botId, status: { in: HOLDING } } }),
        ]);
        if (still && still.controlState !== 'agent') gone = notTheBricks(still.controlState);
        // A rest that stopped waiting for this look has gone ahead: a command now would wake the computer again
        else if (!stillOn() || !still || still.providerRef !== ref || !still.enabled || still.machine !== 'working' || holding === 0) gone = 'asleep';
        // Reads that dragged (a full pool) leave too little of the time a rest waits: then nothing goes out
        if (!gone && !inTime()) gone = 'unreachable';
        if (gone || !still) return null;
        const answered = await provider.exec(ref, lookCommand(ask), { timeoutMs: LOOK_TIMEOUT_MS });
        // Control that moved while the command ran may have let it see a person's turn: that answer is dropped
        const after = await prisma.brickComputer.findUnique({ where: { botId } });
        if (after?.controlState === 'agent' && after.controlEpoch === still.controlEpoch) return answered;
        gone = after && after.controlState !== 'agent' ? notTheBricks(after.controlState) : 'changing_hands';
        return null;
      }),
    );
    if (done === 'fenced' || !done) return gone ?? 'changing_hands';
    if (done.exitCode !== 0 || done.truncated) return 'unreachable';
    return parseLookAnswer(done.stdout) ?? 'unreachable';
  } catch (error) {
    console.error('[Computer] Could not look at a computer:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/computer-look', '[Computer] Could not look at a computer', error);
    return 'unreachable';
  }
}

/** A path as a file list may show it: from the home folder, no way out of it, nothing hidden. */
const shownPath = (path: unknown): path is string =>
  typeof path === 'string' && path.length > 0 && path.length <= 300 && !path.startsWith('/') && !/[\u0000-\u001f\u007f]/.test(path) && !path.split('/').some((part) => part.startsWith('.'));

const iso = (seconds: unknown): string => new Date((typeof seconds === 'number' && Number.isFinite(seconds) ? seconds : 0) * 1000).toISOString();

const FINGERPRINT = /^[0-9a-f]{64}$/;

/** The files the computer left closed, checked one by one. */
function closedNow(value: unknown): ClosedFile[] {
  return (Array.isArray(value) ? (value as Record<string, unknown>[]) : [])
    .filter((one) => shownPath(one?.path) && typeof one.sha256 === 'string' && FINGERPRINT.test(one.sha256))
    .slice(0, CLOSED_FILES_MAX)
    .map((one) => ({ path: one.path as string, sha256: one.sha256 as string }));
}

/** The list the computer just gave, checked line by line. */
function filesNow(answer: Record<string, unknown>, now: Date, limit: number): LookedFiles {
  const items = (Array.isArray(answer.items) ? (answer.items as Record<string, unknown>[]) : [])
    .filter((entry) => shownPath(entry?.path) && typeof entry.bytes === 'number')
    .map((entry) => ({ path: entry.path as string, bytes: entry.bytes as number, modifiedAt: iso(entry.modifiedAt) }));
  const count = typeof answer.count === 'number' ? answer.count : items.length;
  return { source: 'now', listedAt: now.toISOString(), items: items.slice(0, limit), count, more: answer.more === true || items.length > limit };
}

/** The list kept when the last job ended, narrowed the way the computer's own would be. */
function filesKept(value: unknown, path: string | undefined, query: string | undefined, limit: number): LookedFiles {
  const list = readFilesList(value);
  if (!list) return { source: 'none', listedAt: null, items: [], count: 0, more: false };
  const folder = (path ?? '').replace(/^\.?\/+|\/+$/g, '');
  const want = (query ?? '').toLowerCase();
  const found = list.items.filter((entry) => shownPath(entry.path) && (!folder || folder === '.' || entry.path.startsWith(`${folder}/`)) && (!want || entry.path.toLowerCase().includes(want)));
  return { source: 'last_job', listedAt: list.listedAt, items: found.slice(0, limit), count: found.length, more: list.more || found.length > limit };
}

/** Puts how long it plays on each sound or video file the inventory measured, only while it is the file that was measured (the same path, size and time of change). */
function timed(files: LookedFiles, inventory: Inventory | null): LookedFiles {
  if (!inventory) return files;
  const lengths = new Map(inventory.media.map((one) => [`${one.path}\n${one.bytes}\n${iso(one.modifiedAt)}`, one.seconds]));
  return {
    ...files,
    items: files.items.map((item) => {
      const seconds = lengths.get(`${item.path}\n${item.bytes}\n${item.modifiedAt}`);
      return seconds === undefined ? item : { ...item, seconds };
    }),
  };
}

const clip = (text: string, max: number): string => (Array.from(text).length > max ? `${Array.from(text).slice(0, max - 1).join('')}…` : text);
/** A long run of letters and digits in an address is a key or a session as often as not. */
const noLongRuns = (text: string): string => text.replace(/(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}/g, '…');

/** The person's jobs on this Brick, newest first; those a `query` names (by title or by a file given or made) are told in full. */
async function jobsOf(botId: string, personId: string, full: boolean, query: string | undefined): Promise<{ jobs: LookedJob[]; onRecord: number }> {
  const where = { botId, personId };
  const [rows, onRecord] = await Promise.all([
    prisma.computerJob.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: JOBS_LOOKED,
      include: {
        inputs: { select: { name: true, state: true, bytes: true }, orderBy: { createdAt: 'asc' } },
        effects: { select: { effectKey: true, kind: true, state: true, evidence: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
        files: { select: { name: true }, orderBy: { createdAt: 'asc' } },
      },
    }),
    prisma.computerJob.count({ where }),
  ]);
  const ids = rows.map((row) => row.id);
  const handed = await handedPathsOf(ids);
  const made = (row: (typeof rows)[number]): string[] => {
    const names: string[] = [];
    for (const one of row.files) {
      const name = fileNameOf(one.name);
      if (name && !names.includes(name)) names.push(name);
    }
    if (row.writes) for (const name of filesMadeBy(row.endFiles, row.startFiles, new Set(handed.get(row.id) ?? []))) if (!names.includes(name)) names.push(name);
    return names;
  };
  const listed = rows.map((row) => ({ row, made: made(row) }));
  const want = (query ?? '').trim().toLowerCase();
  const named = want
    ? listed.filter(({ row, made: files }) => [row.title, ...row.inputs.map((input) => input.name), ...files].some((text) => text.toLowerCase().includes(want)))
    : listed;
  const chosen = named.slice(0, full ? JOBS_IN_FULL : JOBS_LISTED);
  const facts = full ? await endingFacts(chosen.map(({ row }) => row)) : null;
  const jobs: LookedJob[] = [];
  for (const { row, made: files } of chosen) {
    const live = !['done', 'stopped', 'failed'].includes(row.status);
    const job: LookedJob = {
      title: row.title,
      status: row.status,
      queuedFor: row.status === 'queued' ? row.queuedFor : null,
      waitingFor: row.status === 'waiting' ? row.waitingFor : null,
      endedBy: row.endedBy,
      askedAt: row.createdAt,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      given: row.inputs.map((input) => ({ name: fileNameOf(input.name) ?? 'a file', state: input.state, bytes: input.bytes })),
      made: files.slice(0, 20),
    };
    if (full) {
      const [steps, messages, visits] = await Promise.all([
        stepsOf(row.id),
        prisma.computerJobNote.count({ where: { jobId: row.id } }),
        // Sites the person opened themselves while they had control are theirs: not told
        prisma.computerJobVisit.findMany({ where: { jobId: row.id, kind: { in: ['visit', 'post'] }, by: { not: 'person' } }, orderBy: [{ at: 'desc' }, { id: 'desc' }], take: PAGES_MAX * 2 }),
      ]);
      const places = (kind: string) =>
        visits
          .filter((visit) => visit.kind === kind && visit.host)
          .slice(0, PAGES_MAX)
          .reverse()
          .map((visit) => ({ site: visit.host as string, page: noLongRuns(visit.path ?? ''), times: visit.count, failed: visit.failed, by: visit.by }));
      job.details = {
        asked: live && row.brief ? clip(redactFileText(row.brief), 1500) : null,
        why: facts?.get(row.id)?.why ?? null,
        steps: steps.slice(-STEPS_MAX).map((step) => step.label),
        messages,
        pages: places('visit'),
        sent: places('post').map(({ site, page, times, by }) => ({ site, page, times, by })),
        wentOut: effectsOf(row),
      };
    }
    jobs.push(job);
  }
  return { jobs, onRecord };
}

/** What a Brick sees when it looks at its computer for its owner. Null when the Brick is not theirs. Reads only. */
export async function lookAtComputer(botId: string, personId: string, input: LookInput, now: Date = new Date()): Promise<Look | null> {
  if (!(await brickOf(botId, personId))) return null;
  const row = await prisma.brickComputer.findUnique({ where: { botId } });
  const has = !!row && (row.enabled || !!row.madeAt);
  const look: Look = {
    mine: true,
    computer: { has, on: !!row && row.enabled, state: row?.machine ?? 'none', madeAt: row?.madeAt ?? null, lastWorkedAt: row?.lastWorkedAt ?? null, savedCopyAt: row?.filesSavedAt ?? null },
    how: HOW,
    now: false,
    notNow: null,
  };
  if (!has) return look;
  const { view, path, query, offset } = input;
  if (view === 'jobs') {
    const found = await jobsOf(botId, personId, true, query);
    look.jobs = found.jobs;
    look.jobsOnRecord = found.onRecord;
    return look;
  }
  const allow = input.allow?.length ? input.allow : undefined;
  const ask: LookAsk =
    view === 'read'
      ? { verb: 'read', path: path ?? '', offset, allow }
      : view === 'search'
        ? { verb: 'search', query: query ?? '', path, allow }
        : view === 'files'
          ? { verb: 'files', path, query }
          : { verb: 'files' };
  const answer = await lookNow(botId, ask);
  if (typeof answer === 'string') look.notNow = answer;
  else look.now = true;
  const live = typeof answer === 'string' ? null : answer;
  if (view === 'read') {
    const file = { path: path ?? '' };
    if (live) {
      if (live.folder === true) {
        look.file = { ...file, folder: true };
        look.files = filesNow((live.listing ?? {}) as Record<string, unknown>, now, FILES_SHOWN);
      } else if (live.missing === true) look.file = { ...file, missing: true };
      else {
        const needsYes = live.needsYes === true;
        if (needsYes) look.closed = closedNow([{ path: live.canonical, sha256: live.sha256 }]);
        look.file = {
          ...file,
          bytes: typeof live.bytes === 'number' ? live.bytes : 0,
          modifiedAt: iso(live.modifiedAt),
          ...(typeof live.seconds === 'number' ? { seconds: live.seconds } : {}),
          ...(typeof live.sha256 === 'string' && /^[0-9a-f]{64}$/.test(live.sha256) ? { sha256: live.sha256 } : {}),
          ...(live.binary === true ? { binary: true } : {}),
          ...(live.withheld === true ? { withheld: true } : {}),
          ...(needsYes ? { needsYes: true } : {}),
          ...(live.tooBig === true ? { tooBig: true } : {}),
          ...(!needsYes && typeof live.text === 'string' ? { text: redactFileText(live.text), offset: typeof live.offset === 'number' ? live.offset : 0, next: typeof live.next === 'number' ? live.next : null } : {}),
        };
      }
    } else {
      // Not looked at: what the last job's list says of it, without its contents
      const kept = filesKept(row?.filesList, undefined, undefined, FILES_SHOWN);
      const entry = timed(kept, keptInventory(row?.filesList)).items.find((one) => one.path === path);
      look.file = entry ? { ...file, bytes: entry.bytes, modifiedAt: entry.modifiedAt, ...(entry.seconds === undefined ? {} : { seconds: entry.seconds }) } : file;
    }
    return look;
  }
  if (view === 'search') {
    if (live) {
      look.matches = (Array.isArray(live.matches) ? (live.matches as Record<string, unknown>[]) : [])
        .filter((match) => shownPath(match?.path) && typeof match.text === 'string')
        .map((match) => ({ path: match.path as string, line: typeof match.line === 'number' ? match.line : 0, text: redactFileText(match.text as string) }));
      look.matchesMore = live.more === true;
      const closed = closedNow(live.closed);
      if (closed.length) look.closed = closed;
    } else look.files = timed(filesKept(row?.filesList, path, query, FILES_SHOWN), keptInventory(row?.filesList));
    return look;
  }
  look.files = live ? filesNow(live, now, view === 'files' ? FILES_SHOWN : OVERVIEW_FILES) : filesKept(row?.filesList, view === 'files' ? path : undefined, view === 'files' ? query : undefined, view === 'files' ? FILES_SHOWN : OVERVIEW_FILES);
  // Names the person gave and names that were made are part of "what is on it", also for a file that has left the list
  const found = await jobsOf(botId, personId, false, view === 'files' ? query : undefined);
  look.jobs = found.jobs;
  look.jobsOnRecord = found.onRecord;
  if (view === 'overview') {
    const system = live ? await lookNow(botId, { verb: 'system' }) : null;
    const read = system && typeof system !== 'string' ? inventoryFrom(system, now) : null;
    look.inventoryNow = !!read;
    look.inventory = read ?? keptInventory(row?.filesList);
  }
  look.files = timed(look.files, look.inventory ?? keptInventory(row?.filesList));
  return look;
}

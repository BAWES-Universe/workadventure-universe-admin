/**
 * Bot limits (#666): what each limit is called, its recommended value, and which values can be saved. No database here,
 * so the Orbit pages read the same values the server does. Saving and reading them is lib/bot-limits.ts.
 *
 * Three people set them. A super admin sets Universe AI's reply limits, the artifact limits, the "Say when nothing was
 * saved" switch, fair usage and what bots keep of the files in their chats. A key's owner sets the reply limits of bots on that key. A bot's editors can lower the
 * longest reply and the steps for that one bot, never raise them above its key's.
 */

/** The reply limits, the same for Universe AI and for every key. */
export interface ReplyLimits {
  /** Longest reply, in tokens: what the AI is told it may write in one go, an artifact and any thinking included. */
  reply: number;
  /** Tool steps in one reply before it must answer. */
  steps: number;
  /** Times a cut-off chat answer carries on by itself. */
  continue: number;
  /** Earlier messages in the chat it reads before each reply. */
  memory: number;
  /** Characters it takes in from one web page or file. */
  read: number;
  /** Seconds it waits when its AI goes quiet before it gives up. */
  wait: number;
  /** This person's newest files it sees before each reply (#1508); 0 shows none. */
  recentFiles: number;
  /** Files and artifacts one search gives back (#1508). */
  results: number;
  /** Characters it opens of a file from an earlier message at once (#1508); never more than `read`. */
  part: number;
  /** Characters of its searches, reads and makes one reply keeps while it works (#1508); past this the oldest shrink to a line. */
  room: number;
}

/** What bots keep of the files in their chats (#1508), for all bots. */
export interface FileLimits {
  /** Characters of a document's text, or of the prompt a bot made a file with, kept to find and read again. */
  text: number;
  /** Days a file stays findable; 0 keeps it until the person asks the bot to forget them. */
  findable: number;
  /** Days a guest's files stay, in the chat they came in. */
  guestDays: number;
  /** The most a ZIP may unpack to when a bot reads it, all its files together (what a PDF or Office file inside unpacks to counts), in MB. */
  zipTotalMb: number;
  /** The most one file inside a ZIP may be, unpacked, in MB. */
  zipFileMb: number;
}

/** The artifact limits, for all bots. */
export interface ArtifactLimits {
  /** Size of one version, in MB. */
  size: number;
  /** Versions one artifact keeps; 0 keeps all of them. */
  versions: number;
  /** Seconds saving a version may take before the bot is told it failed. */
  save: number;
  /** Songs, images and videos a bot adds to an artifact in one save, all together, in MB (#1510); 0 lets none in. */
  media: number;
  /** Songs, images and videos one artifact can hold after a save (#696); a save that would leave more is refused. */
  mediaFiles: number;
}

/** Universe AI fair usage (#1159): replies one person (or all guests on one bot) get every few hours. */
export interface FairUsage {
  signedIn: number;
  guest: number;
  guestPool: number;
}

/** A person's own Bricks (game #1996) and the Brick for guests (game #1997). */
export interface BrickLimits {
  /** Days a deleted Brick waits before it is gone for good; Undo gives it back until then. */
  undoDays: number;
  /** Times the same kind of job has to come back before a Brick suggests a Brick for it. */
  offerAfter: number;
  /** Replies one guest gets from the Brick for guests in each window. Its own allowance, apart from a guest's replies from a host's bots. */
  guestReplies: number;
  /** Replies all guests together get from the Brick for guests in one universe in each window. */
  universePool: number;
  /** Minutes a visiting Brick stays after the bot server last found its person in a room: it is how a visit ends when the person leaves Universe (game #2005). */
  visitEndsMinutes: number;
  /** Days after which someone who only met a Brick, and never wrote to it, can no longer start a direct message. Once they have written, nothing but a decision ends it (game #2005, "People who met"). */
  metExpiresDays: number;
  /** Goals and tasks one person can have going at once, paused ones included (game #2002); done ones do not count. */
  itemsPerPerson: number;
  /** The shortest wait between two runs of one reminder, schedule, watch or goal, in minutes. */
  shortestRepeat: number;
  /** Runs one person's watches, schedules and goals get in a day, all together. A reminder is fixed text with no AI, so it never uses them. */
  runsPerDay: number;
  /** Minutes a run may take before it is given up and counted as failed. */
  longestRun: number;
  /** Minutes a computer waits for a person to take over after Brick handed over; then the job ends and its room goes back (game #2000). */
  computerWait: number;
  /** Minutes the owner's own open browser may sit with nothing typed, clicked or pointed before it closes; 0 never closes it for that (it still closes when its screen is gone, or their month is used up). */
  browserIdleMinutes: number;
  /** Minutes a card that a goal or task put up (it needs the person's yes before it goes on) waits for the person. A later check of the same thing joins that card. When the time is up the card ends. */
  scheduledCardWait: number;
  /** Minutes Snooze moves a reminder or briefing by. */
  snooze: number;
  /** Runs of a watch or goal that fail one after another before Brick tells the person. A reminder or briefing tells on the first. */
  failuresBeforeTelling: number;
  /** The share, in percent, of one person's Universe AI usage window that goals and tasks may use, so live chat always keeps room. */
  goalsShare: number;
  /** The share, in percent, of one person's computer time for the month that goals and tasks may use, so what they ask for in chat keeps room. */
  goalsComputerShare: number;
  /** Brick tells whoever pays, once a month, when this much (percent) of their computer time is used. 0: it never does. */
  computerWarnPercent: number;
  /** Apps one bot or Brick can use at once, by hand or lent. */
  appsPerBot: number;
  /** Minutes the safe form for a key stays open after a Brick or a person asks for it (game #2044); then it is asked for again. */
  keyFormMinutes: number;
  /** Times a key may be tried in one safe form before it is asked for again. */
  keyTries: number;
  /** Seconds a request to an app that uses a key may take before it is given up. */
  keyCallSeconds: number;
  /** Kilobytes of an app's answer that are read; a longer answer is cut. */
  keyAnswerKb: number;
  /**
   * Checkouts every page may start in an hour, all together, and asks about payments in an hour (each counted on its own). Bricks using
   * their owner's own key are never counted here or anywhere: a person's own keys are never limited by Universe (Khalid, 26 Nov 2026).
   * The saved name is kept so a value saved before stays.
   */
  keyCallsPlatform: number;
  /** Checkouts one visitor may start on one page in an hour (game #2044). */
  checkoutsPerVisitor: number;
  /** Checkouts all visitors together may start on one page in an hour. */
  checkoutsPerPage: number;
  /** Checkouts all of one person's pages may start in an hour. */
  checkoutsPerOwner: number;
  /** Hours a checkout nobody paid stays open before it is closed as not paid. */
  checkoutOpenHours: number;
  /** Hours after a checkout was closed as not paid that a payment which still completes is counted (the service may hold it longer). */
  latePaymentHours: number;
  /** Seconds the service is left alone between two asks about the same payment. */
  paymentCheckSeconds: number;
  /** How many times an hour the services of one owner may be asked about their payments, however many pages and buyers there are. Counted apart from Bricks' own uses of keys. */
  paymentLooksPerOwner: number;
  /** What a Brick's owner starts with when they let other people ask for a job from an app (game #2006): uses a day for everyone together. The owner can change it for their own app. */
  sharedUsesEveryone: number;
  /** The same, uses a day for each person. */
  sharedUsesPerPerson: number;
  /** The quiet ceiling on tries at one shared app in an hour, a failed try included (a failed try gives its use back, never its place here). */
  sharedTriesPerHour: number;
  /** Times one ask may come again with the same id before it is turned away; a repeat never runs the job a second time. */
  sharedRetries: number;
  /** Shared jobs of one app running or not yet settled at the same moment. */
  sharedJobsAtOnce: number;
  /** Minutes after which a shared job that was never settled stops counting as running (its use still counts, it is not given back). */
  sharedJobMinutes: number;
  /** Templates in each of the three short lists under "Start from a template" (game #2008): starred, picks, and Bricks the person has met. */
  templateList: number;
  /** Days a Brick's computer sits unused before it is packed into our own storage (cold storage) and made again on the next use. Its files and its Files list stay. */
  coldStorageDays: number;
  /** New Bricks one person can make in an hour, all ways together: New Brick, a template, and asking a Brick in chat. The agreed default is 30; it only stops a script from flooding the system. */
  newPerHour: number;
  /** Files a finished computer job hands over to the person's chat as cards, newest first; the others are only named. */
  computerFiles: number;
  /** Megabytes the largest file may be that a finished computer job hands over; a bigger one is only named. */
  computerFileMb: number;
  /** Hours a paused computer job keeps its own browser sign-ins and open pages, locked away from every other job. After that they are dropped: the job stays paused, and it signs in again when it carries on. */
  pausedSignInsHours: number;
  /** Steps of one computer job kept for its Activity list (what it has done so far), newest kept; older ones drop off. */
  computerSteps: number;
}

/** What a super admin sets, all in one place. */
export interface ServerLimits {
  universeAi: ReplyLimits;
  artifacts: ArtifactLimits;
  /** "Say when nothing was saved": a bot that claims an artifact it never saved tries once more, then the chat says so. */
  guard: boolean;
  fairUsage: FairUsage;
  files: FileLimits;
  bricks: BrickLimits;
}

export const REPLY_LIMITS_RECOMMENDED: ReplyLimits = { reply: 32000, steps: 30, continue: 2, memory: 20, read: 50000, wait: 60, recentFiles: 5, results: 10, part: 8000, room: 80000 };
export const ARTIFACT_LIMITS_RECOMMENDED: ArtifactLimits = { size: 2, versions: 0, save: 30, media: 50, mediaFiles: 50 };
export const FILE_LIMITS_RECOMMENDED: FileLimits = { text: 2_000_000, findable: 0, guestDays: 1, zipTotalMb: 50, zipFileMb: 5 };
export const FAIR_USAGE_RECOMMENDED: FairUsage = { signedIn: 30, guest: 10, guestPool: 200 };
export const BRICK_LIMITS_RECOMMENDED: BrickLimits = { undoDays: 7, offerAfter: 3, guestReplies: 10, universePool: 200, visitEndsMinutes: 10, metExpiresDays: 30, itemsPerPerson: 20, shortestRepeat: 30, runsPerDay: 24, longestRun: 10, computerWait: 60, browserIdleMinutes: 0, scheduledCardWait: 1_440, snooze: 60, failuresBeforeTelling: 3, goalsShare: 30, goalsComputerShare: 30, computerWarnPercent: 0, appsPerBot: 5, keyFormMinutes: 30, keyTries: 5, keyCallSeconds: 20, keyAnswerKb: 256, keyCallsPlatform: 20_000, checkoutsPerVisitor: 10, checkoutsPerPage: 100, checkoutsPerOwner: 300, checkoutOpenHours: 24, latePaymentHours: 72, paymentCheckSeconds: 5, paymentLooksPerOwner: 2_000, sharedUsesEveryone: 20, sharedUsesPerPerson: 3, sharedTriesPerHour: 60, sharedRetries: 2, sharedJobsAtOnce: 3, sharedJobMinutes: 10, templateList: 10, computerFiles: 5, computerFileMb: 25, coldStorageDays: 14, pausedSignInsHours: 24, computerSteps: 200, newPerHour: 30 };
/** The fair usage window. Shown on the rows ("every 5 hours"), not a row of its own. */
export const FAIR_USAGE_WINDOW_HOURS = 5;

export const SERVER_LIMITS_RECOMMENDED: ServerLimits = {
  universeAi: REPLY_LIMITS_RECOMMENDED,
  artifacts: ARTIFACT_LIMITS_RECOMMENDED,
  guard: true,
  fairUsage: FAIR_USAGE_RECOMMENDED,
  files: FILE_LIMITS_RECOMMENDED,
  bricks: BRICK_LIMITS_RECOMMENDED,
};

/**
 * The values that can be saved: anything a person might mean, nothing that would break a reply (no 0 tokens, no
 * negative wait). These are not limits on what bots make; the limits are the values people pick inside them.
 */
export interface Range {
  min: number;
  max: number;
  /** Whole numbers only (everything but the artifact sizes in MB). */
  whole?: boolean;
}

const REPLY_RANGES: Record<keyof ReplyLimits, Range> = {
  reply: { min: 256, max: 1_000_000, whole: true },
  steps: { min: 1, max: 500, whole: true },
  continue: { min: 0, max: 10, whole: true },
  memory: { min: 1, max: 1_000, whole: true },
  read: { min: 1_000, max: 5_000_000, whole: true },
  wait: { min: 5, max: 3_600, whole: true },
  recentFiles: { min: 0, max: 100, whole: true },
  results: { min: 1, max: 100, whole: true },
  part: { min: 1_000, max: 5_000_000, whole: true },
  room: { min: 5_000, max: 5_000_000, whole: true },
};

const FILE_RANGES: Record<keyof FileLimits, Range> = {
  text: { min: 10_000, max: 50_000_000, whole: true },
  findable: { min: 0, max: 36_500, whole: true },
  guestDays: { min: 1, max: 3_650, whole: true },
  // The most the bot server's parser process is built to take (game bots/services/filereading/limits.ts)
  zipTotalMb: { min: 1, max: 512, whole: true },
  zipFileMb: { min: 1, max: 64, whole: true },
};

const ARTIFACT_RANGES: Record<keyof ArtifactLimits, Range> = {
  size: { min: 0.1, max: 100 },
  versions: { min: 0, max: 1_000_000, whole: true },
  save: { min: 5, max: 600, whole: true },
  media: { min: 0, max: 1_000 },
  mediaFiles: { min: 1, max: 10_000, whole: true },
};

const FAIR_USAGE_RANGES: Record<keyof FairUsage, Range> = {
  signedIn: { min: 1, max: 1_000_000, whole: true },
  guest: { min: 1, max: 1_000_000, whole: true },
  guestPool: { min: 1, max: 1_000_000, whole: true },
};

/** Times a goal or task's run that was claimed but never reported is handed out again (with the same run id) before it counts as failed. */
export const RUN_TRIES = 3;

const BRICK_RANGES: Record<keyof BrickLimits, Range> = {
  undoDays: { min: 1, max: 365, whole: true },
  // Never 1: a job that came once has not come back
  offerAfter: { min: 2, max: 100, whole: true },
  guestReplies: { min: 1, max: 1_000_000, whole: true },
  universePool: { min: 1, max: 1_000_000, whole: true },
  visitEndsMinutes: { min: 1, max: 1_440, whole: true },
  metExpiresDays: { min: 1, max: 3_650, whole: true },
  itemsPerPerson: { min: 1, max: 10_000, whole: true },
  shortestRepeat: { min: 1, max: 525_600, whole: true },
  runsPerDay: { min: 1, max: 100_000, whole: true },
  longestRun: { min: 1, max: 1_440, whole: true },
  computerWait: { min: 1, max: 1_440, whole: true },
  browserIdleMinutes: { min: 0, max: 1_440, whole: true },
  scheduledCardWait: { min: 1, max: 10_080, whole: true },
  snooze: { min: 1, max: 10_080, whole: true },
  failuresBeforeTelling: { min: 1, max: 100, whole: true },
  goalsShare: { min: 1, max: 100, whole: true },
  goalsComputerShare: { min: 1, max: 100, whole: true },
  computerWarnPercent: { min: 0, max: 99, whole: true },
  appsPerBot: { min: 1, max: 100, whole: true },
  keyFormMinutes: { min: 1, max: 1_440, whole: true },
  keyTries: { min: 1, max: 100, whole: true },
  keyCallSeconds: { min: 1, max: 300, whole: true },
  keyAnswerKb: { min: 1, max: 10_240, whole: true },
  keyCallsPlatform: { min: 1, max: 100_000_000, whole: true },
  checkoutsPerVisitor: { min: 1, max: 100_000, whole: true },
  checkoutsPerPage: { min: 1, max: 10_000_000, whole: true },
  checkoutsPerOwner: { min: 1, max: 10_000_000, whole: true },
  checkoutOpenHours: { min: 1, max: 720, whole: true },
  latePaymentHours: { min: 1, max: 2_160, whole: true },
  paymentCheckSeconds: { min: 1, max: 3_600, whole: true },
  paymentLooksPerOwner: { min: 1, max: 10_000_000, whole: true },
  sharedUsesEveryone: { min: 1, max: 1_000_000, whole: true },
  sharedUsesPerPerson: { min: 1, max: 1_000_000, whole: true },
  sharedTriesPerHour: { min: 1, max: 1_000_000, whole: true },
  sharedRetries: { min: 0, max: 20, whole: true },
  sharedJobsAtOnce: { min: 1, max: 1_000, whole: true },
  sharedJobMinutes: { min: 1, max: 1_440, whole: true },
  templateList: { min: 1, max: 100, whole: true },
  coldStorageDays: { min: 1, max: 3_650, whole: true },
  computerSteps: { min: 10, max: 5_000, whole: true },
  newPerHour: { min: 1, max: 100_000, whole: true },
  computerFiles: { min: 0, max: 50, whole: true },
  // Never more than the chat server takes in one upload (the bot server's upload cap)
  computerFileMb: { min: 1, max: 50, whole: true },
  pausedSignInsHours: { min: 1, max: 720, whole: true },
};

/** The values each group can hold, for the pages to say ("Between 1 and 100 files") before anything is sent. */
export const LIMIT_RANGES = { reply: REPLY_RANGES, artifacts: ARTIFACT_RANGES, fairUsage: FAIR_USAGE_RANGES, files: FILE_RANGES, bricks: BRICK_RANGES };

const fits = (value: unknown, range: Range): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= range.min && value <= range.max && (!range.whole || Number.isInteger(value));

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A saved group read back: each value that is there and fits, the recommended one for the rest. */
function readGroup<T extends object>(saved: unknown, ranges: Record<keyof T, Range>, recommended: T): T {
  const out = { ...recommended };
  if (!isRecord(saved)) return out;
  for (const key of Object.keys(ranges) as (keyof T)[]) {
    const value = saved[key as string];
    if (fits(value, ranges[key])) (out as Record<keyof T, number>)[key] = value;
  }
  return out;
}

/**
 * A key's or Universe AI's reply limits as saved. "Reads from an earlier file" is never more than "Reads from a page or
 * file": where only the second was ever saved, lower than 8,000, the first starts at the same value.
 */
export function readReplyLimits(saved: unknown): ReplyLimits {
  const limits = readGroup(saved, REPLY_RANGES, REPLY_LIMITS_RECOMMENDED);
  const partSaved = isRecord(saved) && fits(saved.part, REPLY_RANGES.part);
  return !partSaved && limits.part > limits.read ? { ...limits, part: limits.read } : limits;
}

/**
 * Why a set of reply limits can't be saved together, in the words the page shows, or null when it can. A value above
 * "Reads from a page or file" is turned down, never cut quietly.
 */
export function replyLimitsProblem(limits: ReplyLimits, changed: Partial<ReplyLimits> = {}): string | null {
  if (limits.part <= limits.read) return null;
  if (changed.read !== undefined && changed.part === undefined) {
    return `Reads from a page or file can't be less than Reads from an earlier file (${limits.part.toLocaleString('en')} characters). Lower that one first.`;
  }
  return `Reads from an earlier file can't be more than Reads from a page or file (${limits.read.toLocaleString('en')} characters).`;
}

export function readServerLimits(saved: unknown): ServerLimits {
  const all = isRecord(saved) ? saved : {};
  return {
    universeAi: readReplyLimits(all.universeAi),
    artifacts: readGroup(all.artifacts, ARTIFACT_RANGES, ARTIFACT_LIMITS_RECOMMENDED),
    guard: typeof all.guard === 'boolean' ? all.guard : SERVER_LIMITS_RECOMMENDED.guard,
    fairUsage: readGroup(all.fairUsage, FAIR_USAGE_RANGES, FAIR_USAGE_RECOMMENDED),
    files: readGroup(all.files, FILE_RANGES, FILE_LIMITS_RECOMMENDED),
    bricks: readGroup(all.bricks, BRICK_RANGES, BRICK_LIMITS_RECOMMENDED),
  };
}

export type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

/** Limits that no longer exist. `bricks.keyCallsPerPerson`: a person's own key is never limited by Universe (26 Nov 2026). */
const RETIRED_LIMITS = new Set(['bricks.keyCallsPerPerson']);

/** A change to one group: only known names, each inside its range. Says which one is wrong. */
function checkGroup<T extends object>(input: unknown, ranges: Record<keyof T, Range>, group: string): Checked<Partial<T>> {
  if (!isRecord(input)) return { ok: false, error: `${group} must be an object` };
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(input)) {
    // Only the limits' own names: `constructor` and `toString` are on every object and are not limits
    const range = Object.prototype.hasOwnProperty.call(ranges, key) ? (ranges as Record<string, Range | undefined>)[key] : undefined;
    // A limit that was taken away (a page opened before it went may still send it) is let go quietly, never saved
    if (!range && RETIRED_LIMITS.has(`${group}.${key}`)) continue;
    if (!range) return { ok: false, error: `Unknown limit: ${group}.${key}` };
    if (!fits(value, range)) {
      return { ok: false, error: `${group}.${key} must be ${range.whole ? 'a whole number ' : ''}from ${range.min.toLocaleString('en')} to ${range.max.toLocaleString('en')}` };
    }
    (out as Record<string, number>)[key] = value as number;
  }
  return { ok: true, value: out };
}

export const checkReplyLimits = (input: unknown, group = 'limits'): Checked<Partial<ReplyLimits>> => checkGroup(input, REPLY_RANGES, group);

/** A super admin's change, as it can be sent: any of the parts, each with only the values that change. */
export type ServerLimitsChange = Partial<{
  universeAi: Partial<ReplyLimits>;
  artifacts: Partial<ArtifactLimits>;
  guard: boolean;
  fairUsage: Partial<FairUsage>;
  files: Partial<FileLimits>;
  bricks: Partial<BrickLimits>;
}>;

/** A super admin's change: any of the six parts, each checked. */
export function checkServerLimits(input: unknown): Checked<ServerLimitsChange> {
  if (!isRecord(input)) return { ok: false, error: 'Expected an object' };
  const out: ServerLimitsChange = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === 'guard') {
      if (typeof value !== 'boolean') return { ok: false, error: 'guard must be true or false' };
      out.guard = value;
      continue;
    }
    const ranges =
      key === 'universeAi' ? REPLY_RANGES : key === 'artifacts' ? ARTIFACT_RANGES : key === 'fairUsage' ? FAIR_USAGE_RANGES : key === 'files' ? FILE_RANGES : key === 'bricks' ? BRICK_RANGES : null;
    if (!ranges) return { ok: false, error: `Unknown setting: ${key}` };
    const checked = checkGroup(value, ranges as Record<string, Range>, key);
    if (!checked.ok) return checked;
    (out as Record<string, unknown>)[key] = checked.value;
  }
  return { ok: true, value: out };
}

/** A bot's own longest reply or steps: null follows the key, a number is at least the smallest value that can be saved. */
export function checkBotLimit(value: unknown, which: 'reply' | 'steps'): Checked<number | null> {
  if (value === null) return { ok: true, value: null };
  const range = REPLY_RANGES[which];
  if (!fits(value, range)) return { ok: false, error: `${which === 'reply' ? 'maxReplyTokens' : 'maxSteps'} must be null or a whole number from ${range.min} to ${range.max.toLocaleString('en')}` };
  return { ok: true, value };
}

/** A bot's limits: its key's (or Universe AI's), with its own longest reply and steps when they are lower. */
export function limitsForBot(base: ReplyLimits, bot: { maxReplyTokens?: number | null; maxSteps?: number | null }): ReplyLimits {
  return {
    ...base,
    reply: bot.maxReplyTokens ? Math.min(base.reply, bot.maxReplyTokens) : base.reply,
    steps: bot.maxSteps ? Math.min(base.steps, bot.maxSteps) : base.steps,
  };
}

/** Bytes in one artifact version. */
export const artifactBytes = (limits: ArtifactLimits): number => Math.round(limits.size * 1024 * 1024);

/** Bytes of media one save may add to an artifact (#1510). */
export const artifactMediaBytes = (limits: ArtifactLimits): number => Math.round(limits.media * 1024 * 1024);

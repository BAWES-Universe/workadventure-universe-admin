/**
 * The Budget page's sums and words (Orbit, Universe AI). No database and no network here, so the page, the scheduled check and the tests
 * work the same figures out the same way.
 *
 * Three rules hold everywhere: a figure that cannot be read is "Unknown", never zero; too little history says so and guesses nothing; and a
 * warning never stops anything.
 */

/** When to warn, in days before something runs out. Saved settings a super admin edits (app_settings 'budget-warnings'). */
export interface WarnSettings {
  warnDays: number;
  urgentDays: number;
}

/** What the settings start from, seeded by the migration: the approved money plan's 7 days, urgent at 2. */
export const WARN_STARTING: WarnSettings = { warnDays: 7, urgentDays: 2 };
export const WARN_RANGE = { min: 1, max: 90 };

export function readWarnSettings(saved: unknown): WarnSettings {
  const record = saved && typeof saved === 'object' && !Array.isArray(saved) ? (saved as Record<string, unknown>) : {};
  const whole = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isInteger(value) && value >= WARN_RANGE.min && value <= WARN_RANGE.max ? value : fallback);
  const warnDays = whole(record.warnDays, WARN_STARTING.warnDays);
  return { warnDays, urgentDays: Math.min(warnDays, whole(record.urgentDays, WARN_STARTING.urgentDays)) };
}

export function checkWarnSettings(input: unknown): { ok: true; value: WarnSettings } | { ok: false; error: string } {
  const record = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
  const whole = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= WARN_RANGE.min && value <= WARN_RANGE.max;
  if (!record || !whole(record.warnDays) || !whole(record.urgentDays)) return { ok: false, error: `Each must be a whole number of days from ${WARN_RANGE.min} to ${WARN_RANGE.max}.` };
  if (record.urgentDays > record.warnDays) return { ok: false, error: 'The urgent warning cannot come before the first one.' };
  return { ok: true, value: { warnDays: record.warnDays, urgentDays: record.urgentDays } };
}

export const DAY_MS = 24 * 60 * 60 * 1000;
/** The days of use a pace is read over. */
export const PACE_DAYS = 7;
/** Less history than this says "Not enough data yet" for days left. */
export const MIN_PACE_DAYS = 2;
/** Less than this says "Not enough data yet" for the month's likely total. */
export const MIN_FORECAST_DAYS = 3;

export type Unit = 'usd' | 'cny' | 'characters';

/**
 * How much a paid service uses a day, from the balances read from it: every drop between two readings is use; a rise is a top-up or a
 * renewal and counts as nothing. Null when the readings span less than `MIN_PACE_DAYS`.
 */
export function paceOfReadings(readings: { at: Date; remaining: number }[], now: Date): number | null {
  const since = now.getTime() - PACE_DAYS * DAY_MS;
  const window = readings.filter((reading) => reading.at.getTime() >= since && reading.at.getTime() <= now.getTime()).sort((a, b) => a.at.getTime() - b.at.getTime());
  if (window.length < 2) return null;
  const span = (window[window.length - 1].at.getTime() - window[0].at.getTime()) / DAY_MS;
  // A reading is taken about once an hour, so a span a little short of two days is two days of readings
  if (span < MIN_PACE_DAYS - 1 / 12) return null;
  let used = 0;
  for (let index = 1; index < window.length; index++) used += Math.max(0, window[index - 1].remaining - window[index].remaining);
  return used / span;
}

/** A pace from what was used in the last `PACE_DAYS`, given when the first use was ever recorded. */
export function paceOfUse(usedInWindow: number, firstAt: Date | null, now: Date, minDays = MIN_PACE_DAYS): number | null {
  if (!firstAt) return null;
  const days = Math.min(PACE_DAYS, (now.getTime() - firstAt.getTime()) / DAY_MS);
  return days < minDays ? null : usedInWindow / days;
}

/** Why there is no "about N days left" for a row. */
export type WhyNoDays =
  | 'not_enough' // too little history
  | 'no_use' // nothing used lately, so nothing runs out
  | 'free' // App use has an explicit zero price, even if earlier steps this month cost money
  | 'refills' // the service tops itself up or bills after use
  | 'unpriced' // some recent use has no price, so the pace is not known
  | 'unknown' // could not be read
  | 'not_set' // the limit has no number
  | 'paused'; // the limit is set to 0 on purpose

/** What one row says about running out. */
export interface Outlook {
  /** Days left at the present pace; null when there is no figure (`why`). */
  days: number | null;
  /** Used up now. */
  out: boolean;
  why: WhyNoDays | null;
  /** A date it starts again by itself (a plan's renewal, a month's reset) comes before it would run out. */
  lasts: 'renews' | 'resets' | null;
  /** Some recent use has no price, so these are the most days that can be left. */
  atMost?: boolean;
}

export function outlookOf(input: { remaining: number; pace: number | null; now: Date; resetsAt?: Date | null; resetKind?: 'renews' | 'resets' }): Outlook {
  if (input.remaining <= 0) return { days: 0, out: true, why: null, lasts: null };
  if (input.pace === null) return { days: null, out: false, why: 'not_enough', lasts: null };
  if (input.pace <= 0) return { days: null, out: false, why: 'no_use', lasts: null };
  const days = input.remaining / input.pace;
  const reset = input.resetsAt && input.resetsAt.getTime() > input.now.getTime() ? input.resetsAt : null;
  const lasts = reset && input.now.getTime() + days * DAY_MS >= reset.getTime() ? (input.resetKind ?? 'resets') : null;
  return { days, out: false, why: null, lasts };
}

export const noOutlook = (why: WhyNoDays): Outlook => ({ days: null, out: false, why, lasts: null });

export type Level = 'soon' | 'urgent';

/** Whether a row is running out: null when it is not, or when there is nothing to say it with. */
export function levelOf(outlook: Outlook, settings: WarnSettings): Level | null {
  if (outlook.out) return 'urgent';
  if (outlook.days === null || outlook.lasts) return null;
  if (outlook.days <= settings.urgentDays) return 'urgent';
  return outlook.days <= settings.warnDays ? 'soon' : null;
}

/**
 * Whether an open warning is over. It takes real room to spare, not a day either side of the line, so a pace that wobbles never opens the
 * same warning again and again. A reading that failed, or too little history, settles nothing.
 */
export function recovered(outlook: Outlook, settings: WarnSettings, now: Date, resetsAt: Date | null): boolean {
  // With use that has no price, the true figure may be worse than this one: no warning is closed on it
  if (outlook.out || outlook.atMost) return false;
  // A limit that was emptied or paused, or a key that was taken away, leaves nothing to warn about
  if (outlook.why) return outlook.why === 'no_use' || outlook.why === 'free' || outlook.why === 'refills' || outlook.why === 'paused' || outlook.why === 'not_set';
  if (outlook.days === null) return false;
  if (outlook.days > settings.warnDays + Math.max(2, Math.ceil(settings.warnDays / 2))) return true;
  return outlook.lasts !== null && !!resetsAt && outlook.days >= (resetsAt.getTime() - now.getTime()) / DAY_MS + 1;
}

/**
 * Whether what is left has grown enough to end a warning: money was added, a billing block was lifted or a limit was raised, and there is
 * real room above the urgent line. The next fall is then a new warning and is said again. A pace that only slowed never does this. Asked for
 * an urgent warning, and for a first one that is past its line again.
 */
export function toppedUp(outlook: Outlook, settings: WarnSettings, before: { room?: number | null; blocked?: boolean; days?: number | null }, after: { room?: number | null; blocked?: boolean }): boolean {
  // A row that could not be read says nothing: not that a block was lifted, nor that anything was added
  if (outlook.out || outlook.why === 'unknown') return false;
  if (before.blocked && !after.blocked) return true;
  if (typeof before.room !== 'number' || typeof after.room !== 'number' || after.room <= before.room) return false;
  // A cent refunded, a file deleted or a job settled a little lower is not money added: the rise is worth a day of use, at the pace it was warned with
  if (before.room > 0 && before.days && ((after.room - before.room) / before.room) * before.days < 1) return false;
  return outlook.lasts !== null || outlook.why === 'unpriced' || (outlook.days !== null && outlook.days > settings.urgentDays + Math.max(2, Math.ceil(settings.urgentDays / 2)));
}

// ---------- Words ----------

export type Lang = 'en' | 'ar';

export const usd = (micros: number): string => `$${(micros / 1_000_000).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function amountOf(value: number, unit: Unit, lang: Lang = 'en'): string {
  if (unit === 'usd') return usd(value);
  if (unit === 'cny') return `¥${(value / 1_000_000).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `${Math.round(value).toLocaleString('en')} ${lang === 'ar' ? 'حرفًا' : 'characters'}`;
}

/** "3 January", in the given time zone (the viewer's on a page; UTC in a message, which has no viewer). */
export function dayWords(date: Date, lang: Lang = 'en', timeZone?: string): string {
  return date.toLocaleDateString(lang === 'ar' ? 'ar-u-nu-latn' : 'en-GB', { day: 'numeric', month: 'long', ...(timeZone ? { timeZone } : {}) });
}

/** "about 2 days left", "less than a day left". */
export function daysWords(days: number, lang: Lang = 'en'): string {
  if (days < 1) return lang === 'ar' ? 'بقي أقل من يوم' : 'less than a day left';
  const whole = Math.round(days);
  if (lang === 'en') return `about ${whole} ${whole === 1 ? 'day' : 'days'} left`;
  if (whole === 1) return 'بقي نحو يوم';
  if (whole === 2) return 'بقي نحو يومين';
  return `بقي نحو ${whole} ${whole <= 10 ? 'أيام' : 'يومًا'}`;
}

/** "at most about 2 days left". */
export function atMostWords(days: number, lang: Lang = 'en'): string {
  if (days < 1) return daysWords(days, lang);
  return lang === 'ar' ? `${daysWords(days, lang)} على الأكثر` : `at most ${daysWords(days, lang)}`;
}

/**
 * The shares of a shared monthly limit that are told, as the Limits page says: "You're told at 50%, 75% and 100%." Each is told once a
 * month, beside the days-left warnings above, under the name the Limits page gives it. A warning never stops anything.
 */
export const SHARE_STEPS = [50, 75, 100] as const;
export type ShareStep = (typeof SHARE_STEPS)[number];
export type ShareItem = 'share_computers' | 'share_apps' | 'share_speech' | 'share_gifts';

/** The highest step reached, or 0 below the first one. `out` says there is no room for one more use, whatever the sum says. */
export function shareReached(used: number, ceiling: number, out: boolean): ShareStep | 0 {
  if (out) return 100;
  return [...SHARE_STEPS].reverse().find((step) => used * 100 >= ceiling * step) ?? 0;
}

/** Everything the page, the home notice and the chat message say a warning with. */
export interface WarningFacts {
  item: ItemId;
  /** 'topup': add money at the service. 'limit': raise our own limit. Never mixed. */
  fix: 'topup' | 'limit';
  days: number | null;
  out: boolean;
  /** A plan's share still left, when the service gives no dollars. */
  percentLeft: number | null;
  remaining: number | null;
  unit: Unit | null;
  renewsAt: string | null;
  runsOutAt: string | null;
  resetsAt: string | null;
  /** What was left when this was worked out, in the row's own measure: a rise means something was added. */
  room?: number | null;
  /** The service is refusing work whatever it has left (an unpaid bill, a used up account). */
  blocked?: boolean;
  /** Some use has no price, so `days` is the most that can be left. */
  atMost?: boolean;
  /** Which one, when there is more than one row of the same job. */
  nth?: number;
  /** Which account a balance warning is about, as an opaque mark. Kept with the warning, never sent to a page or a message. */
  account?: string;
  /** Set on a share-of-limit warning: the step reached, and the sum behind it in the limit's own measure. */
  share?: ShareStep;
  used?: number;
  ceiling?: number;
  measure?: 'usd' | 'seconds';
  /** A share of a budget that Orbit cannot change. */
  locked?: boolean;
  /** Steps up to this one are not said: they had been passed already when the limit was raised. */
  quiet?: number;
  /** Some use this month has no price, so `used` is the least it can be. */
  atLeast?: boolean;
}

/** Another paid account that is switched on: one row each, told apart by a mark of the provider. */
export type OtherJob = 'chat_ai_other' | 'speaking_other' | 'listening_other' | 'voice_other' | 'checks_other';
export type Job = 'speaking' | 'listening' | 'voice' | 'chat_ai' | 'machines' | 'apps_service' | 'files_service' | 'limit_computers' | 'limit_apps' | 'limit_speech' | ShareItem | OtherJob;
export type ItemId = Exclude<Job, OtherJob> | `${OtherJob}:${string}`;

/** Names are the jobs, never the companies behind them. */
export const ITEM_NAMES: Record<Job, [string, string]> = {
  speaking: ['Speaking', 'التحدث'],
  listening: ['Listening', 'الاستماع'],
  voice: ['Speaking and listening', 'التحدث والاستماع'],
  chat_ai: ['Chat and computer AI', 'الدردشة وذكاء الكمبيوتر'],
  chat_ai_other: ['Other chat AI', 'ذكاء دردشة آخر'],
  speaking_other: ['Other speaking service', 'خدمة تحدث أخرى'],
  listening_other: ['Other listening service', 'خدمة استماع أخرى'],
  voice_other: ['Other speaking and listening service', 'خدمة تحدث واستماع أخرى'],
  machines: ['Computer machines', 'أجهزة الكمبيوتر السحابية'],
  apps_service: ['Apps', 'التطبيقات'],
  files_service: ['File storage', 'تخزين الملفات'],
  limit_computers: ['Computers', 'أجهزة الكمبيوتر'],
  // The shared limits go by the names the Limits page gives them, in both kinds of warning
  limit_apps: ['Apps', 'التطبيقات'],
  limit_speech: ['Voice', 'الصوت'],
  checks_other: ['Automatic checks', 'الفحوص التلقائية'],
  share_computers: ['Computers', 'أجهزة الكمبيوتر'],
  share_apps: ['Apps', 'التطبيقات'],
  share_speech: ['Voice', 'الصوت'],
  share_gifts: ['Gifts and extra', 'الهدايا والإضافي'],
};

/** The row's job in words; a second row of the same job is numbered. */
export function itemName(item: ItemId, nth: number | undefined, lang: Lang = 'en'): string {
  const name = ITEM_NAMES[item.split(':')[0] as Job][lang === 'ar' ? 1 : 0];
  return nth && nth > 1 ? `${name} ${nth}` : name;
}

export function warningTitle(facts: WarningFacts, lang: Lang = 'en'): string {
  const name = itemName(facts.item, facts.nth, lang);
  if (facts.share) {
    const computers = facts.item === 'share_computers';
    const what = lang === 'ar' ? (computers ? 'ميزانية الشهر' : 'الحد الشهري') : computers ? 'monthly budget' : 'monthly limit';
    if (facts.share === 100 && shortForSomeone(facts)) return lang === 'ar' ? `${name}: بلغ ${what}` : `${name}: ${what} reached`;
    if (facts.share === 100) return lang === 'ar' ? `${name}: اكتمل استخدام ${what}` : `${name}: ${what} used up`;
    // Computers also count what is set aside, so a step can be reached before that much has been spent
    const taken = computers ? (lang === 'ar' ? 'استُخدم أو حُجز' : 'used or set aside') : lang === 'ar' ? 'استُخدم' : 'used';
    return lang === 'ar' ? `${name}: ${taken} ${facts.share}% من ${what}` : `${name}: ${facts.share}% of the ${what} ${taken}`;
  }
  if (facts.blocked) return lang === 'ar' ? `${name}: متوقفة` : `${name}: stopped`;
  if (facts.out || facts.days === null) return lang === 'ar' ? `${name}: نفد الرصيد` : `${name}: used up`;
  return `${name}: ${facts.atMost ? atMostWords(facts.days, lang) : daysWords(facts.days, lang)}`;
}

/** What stops when each shared limit is used up. */
const AT_LIMIT: Record<ShareItem, [string, string]> = {
  share_computers: ['New computer work waits', 'لا يبدأ عمل جديد على أجهزة الكمبيوتر'],
  share_apps: ['Steps in connected Apps wait', 'تتوقف خطوات التطبيقات المتصلة'],
  share_speech: ['Voice on Universe AI stops', 'يتوقف الصوت على ذكاء Universe'],
  share_gifts: ['No more credit is given out', 'لا يُمنح رصيد جديد'],
};

const shortForSomeone = (facts: WarningFacts) => facts.item === 'share_gifts' && (facts.used ?? 0) < (facts.ceiling ?? 0);

/** "$50.00 of $100.00 used this month.", or the same in minutes of voice; at 100% also what waits, and until when. */
function shareBody(facts: WarningFacts, lang: Lang, timeZone?: string): string {
  const ar = lang === 'ar';
  const seconds = facts.measure === 'seconds';
  const amount = (value: number) => (seconds ? Math.floor(value / 60).toLocaleString('en') : usd(value));
  const used = amount(facts.used ?? 0);
  const ceiling = seconds ? `${amount(facts.ceiling ?? 0)} ${ar ? 'دقيقة' : 'minutes'}` : amount(facts.ceiling ?? 0);
  const taken = facts.item === 'share_gifts' ? ['given', 'مُنح'] : facts.item === 'share_computers' ? ['used or set aside', 'استُخدم أو حُجز'] : ['used', 'استُخدم'];
  const sum = ar ? `${taken[1]} ${used}${facts.atLeast ? ' على الأقل' : ''} من ${ceiling} هذا الشهر.` : `${facts.atLeast ? 'At least ' : ''}${used} of ${ceiling} ${taken[0]} this month.`;
  if (facts.share !== 100) return sum;
  // Gifts and extra can be full with money left: not enough of it for someone who is due credit
  if (shortForSomeone(facts)) {
    const until = facts.resetsAt ? dayWords(new Date(facts.resetsAt), lang, timeZone) : null;
    return ar ? `${sum} لا يمكن منح شخص رصيده المستحق حتى ترفع الحد${until ? ` أو حتى ${until}` : ''}.` : `${sum} Someone due credit cannot be given it until you raise it${until ? `, or until ${until}` : ''}.`;
  }
  const what = AT_LIMIT[facts.item as ShareItem][ar ? 1 : 0];
  const until = facts.resetsAt ? dayWords(new Date(facts.resetsAt), lang, timeZone) : null;
  return ar ? `${sum} ${what} حتى ترفع الحد${until ? ` أو حتى ${until}` : ''}.` : `${sum} ${what} until you raise it${until ? `, or until ${until}` : ''}.`;
}

export function warningBody(facts: WarningFacts, lang: Lang = 'en', timeZone?: string): string {
  const day = (iso: string) => dayWords(new Date(iso), lang, timeZone);
  const ar = lang === 'ar';
  if (facts.share) return shareBody(facts, lang, timeZone);
  if (facts.fix === 'limit') {
    const what = facts.item === 'limit_computers' ? (ar ? 'ميزانية الشهر' : 'monthly budget') : ar ? 'الحد الشهري' : 'monthly limit';
    if (facts.out) {
      const until = facts.resetsAt ? day(facts.resetsAt) : null;
      return ar ? `استُنفدت ${what}. لا يبدأ عمل جديد حتى ترفعها${until ? ` أو حتى ${until}` : ''}.` : `The ${what} is used up. New work waits until you raise it${until ? `, or until ${until}` : ''}.`;
    }
    const when = facts.runsOutAt ? day(facts.runsOutAt) : null;
    if (facts.atMost) {
      return ar ? `بهذه الوتيرة تنفد ${what}${when ? ` قرابة ${when}` : ''} أو قبل ذلك: بعض الاستخدام بلا سعر بعد.` : `At this pace the ${what} is used up${when ? ` around ${when}` : ' soon'}, or sooner: some use has no price yet.`;
    }
    return ar ? `بهذه الوتيرة تنفد ${what}${when ? ` قرابة ${when}` : ''}.` : `At this pace the ${what} is used up${when ? ` around ${when}` : ' soon'}.`;
  }
  const renews = facts.renewsAt ? (ar ? ` تتجدد في ${day(facts.renewsAt)}.` : ` It renews on ${day(facts.renewsAt)}.`) : '';
  if (facts.blocked) return ar ? `ترفض الخدمة العمل حتى تُسوّى فاتورتها.${renews}` : `The service is refusing work until its billing is sorted.${renews}`;
  if (facts.out) return ar ? `لم يبقَ شيء لدى الخدمة.${renews}` : `Nothing is left at the service.${renews}`;
  // A share that rounds to nothing is not nothing
  if (facts.percentLeft === 0) return ar ? `بقي أقل من 1% من باقة الخدمة.${renews}` : `Less than 1% of the service’s plan is left.${renews}`;
  if (facts.percentLeft !== null) return ar ? `بقي ${facts.percentLeft}% من باقة الخدمة.${renews}` : `${facts.percentLeft}% of the service’s plan is left.${renews}`;
  const left = facts.remaining !== null && facts.unit ? amountOf(facts.remaining, facts.unit, lang) : null;
  return ar ? `بقي ${left ?? ''} لدى الخدمة.${renews}` : `${left} is left at the service.${renews}`;
}

/** The warning as the person's own Brick says it in their chat: both languages, and where to act. */
export function warningMessage(facts: WarningFacts, pageUrl: string | null): string {
  const part = (lang: Lang) => {
    const title = warningTitle(facts, lang);
    const estimate = !facts.out && facts.days !== null ? (lang === 'ar' ? ' هذا تقدير من استخدام الأيام الأخيرة.' : ' This is an estimate from the last days of use.') : '';
    return `**${title}.**\n${warningBody(facts, lang, 'UTC')}${estimate}`;
  };
  // A share of a limit is acted on at the limit itself
  const open = facts.share ? 'Open Limits · افتح الحدود' : 'Open Budget · افتح الميزانية';
  return [part('en'), part('ar'), ...(pageUrl ? [`[${open}](${pageUrl})`] : [])].join('\n\n');
}

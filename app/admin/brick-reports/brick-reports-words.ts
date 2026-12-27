import type { Level, ReportArea, ReportKind, ReportState, ReportTab } from '@/lib/brick-reports';

/** The words the Brick reports screens use, in one place. */
export const KIND_WORDS: Record<ReportKind, string> = { problem: 'Problem', cant_do: 'Can’t do', friction: 'Friction', idea: 'Idea' };
export const AREA_WORDS: Record<ReportArea, string> = {
  apps: 'Apps',
  computer: 'Computer',
  pages: 'Pages',
  chat: 'Chat',
  voice: 'Voice',
  map: 'Map',
  memory: 'Memory',
  files: 'Files',
  credit: 'Credit',
  tasks: 'Checks and goals',
  other: 'Other',
};
export const LEVEL_WORDS: Record<Level, string> = { high: 'High', medium: 'Medium', low: 'Low' };
export const STATE_WORDS: Record<ReportState, string> = { new: 'New', working: 'Working on', fixed: 'Fixed', not_a_problem: 'Not a problem' };

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** "9 Bricks · 14 people". */
export const whoLine = (bricks: number, people: number) => (people > 0 ? `${plural(bricks, 'Brick', 'Bricks')} · ${plural(people, 'person', 'people')}` : plural(bricks, 'Brick', 'Bricks'));

/** A day as "19 Nov", in the reader's own time zone. */
export const dayWords = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

export const states = (ar: boolean): Record<ReportState, string> => ar
  ? { new: 'جديد', working: 'قيد العمل', fixed: 'تم الإصلاح', not_a_problem: 'ليست مشكلة' }
  : { new: 'New', working: 'Working on', fixed: 'Fixed', not_a_problem: 'Not a problem' };

/** Arabic counts by its plural rules: none, one, two, a few (3-10), many (11-99), and the rest (100, 101...). `{n}` is the number. */
type ArabicForms = Record<Intl.LDMLPluralRule, string>;
const arabicRules = new Intl.PluralRules('ar');
const arabicCount = (n: number, forms: ArabicForms) => forms[arabicRules.select(n)].replace('{n}', String(n));
const REPORTS_AR: ArabicForms = { zero: 'لا بلاغات مقبولة', one: 'بلاغ مقبول واحد', two: 'بلاغان مقبولان', few: '{n} بلاغات مقبولة', many: '{n} بلاغًا مقبولًا', other: '{n} بلاغ مقبول' };
const EVENTS_AR: ArabicForms = { zero: 'لا أحداث تشخيصية', one: 'حدث تشخيصي واحد', two: 'حدثان تشخيصيان', few: '{n} أحداث تشخيصية', many: '{n} حدثًا تشخيصيًا', other: '{n} حدث تشخيصي' };
const BRICKS_AR: ArabicForms = { zero: '0 Bricks', one: 'Brick واحد', two: '2 Bricks', few: '{n} Bricks', many: '{n} Bricks', other: '{n} Bricks' };
const PEOPLE_AR: ArabicForms = { zero: 'لا أشخاص', one: 'شخص واحد', two: 'شخصان', few: '{n} أشخاص', many: '{n} شخصًا', other: '{n} شخص' };

const counter = (one: string, many: string, arabic: ArabicForms) => (n: number, ar: boolean) => (ar ? arabicCount(n, arabic) : `${n} ${n === 1 ? one : many}`);
/** A case's counts, each with its own word. */
export const countOf = {
  reports: counter('accepted report', 'accepted reports', REPORTS_AR),
  events: counter('diagnostic event', 'diagnostic events', EVENTS_AR),
  bricks: counter('Brick', 'Bricks', BRICKS_AR),
  people: counter('person', 'people', PEOPLE_AR),
};

const EN = {
  stoppedWork: 'Stopped work',
  workContinued: 'Work continued',
  earlierReport: 'Earlier report',
  cameBack: 'Came back',
  rising: 'Rising',
  retried: 'Retried',
  version: 'Version',
  lastSeen: 'Last seen',
  last14Days: 'Last 14 days',
  brickReports: 'Brick reports',
  reportsWithdrawn: 'Reports withdrawn',
  firstSeen: 'First seen',
  ownKey: 'Own key',
  linkedIssue: 'Linked issue',
  fixLive: 'Fix live',
  waitingForLiveVerification: 'Waiting for live verification',
  openAnIssue: 'Open an issue',
  copied: 'Copied',
  copyForAnAgent: 'Copy for an agent',
  workingOnIt: 'Working on it',
  markFixed: 'Mark fixed',
  backToNew: 'Back to New',
  theCountsChangedSince: 'The counts changed since you opened the draft. Check it, then press Create again.',
  githubDidntAnswerPress: 'GitHub didn’t answer. Press Create again: it won’t open a second one.',
  thisIssueIsAlready: 'This issue is already being created. Wait a moment, then try again.',
  theIssueWasOpened: 'The issue was opened, but the report moved meanwhile, so it isn’t linked: ',
  openTheIssue: 'Open the issue',
  thisIsExactlyWhat: 'This is exactly what gets posted on GitHub. Codes and counts only.',
  createTheIssue: 'Create the issue',
  cancel: 'Cancel',
  couldntCreateItFrom: 'Couldn’t create it from here. Open it on GitHub, then paste its link.',
  openTheDraftOn: 'Open the draft on GitHub',
  issueLink: 'Issue link',
  verifyAndLink: 'Verify and link',
  eachReportingOwnerIs: 'Each reporting owner is sent one message once the fix is live. It is sent again if its confirmation is lost.',
  fixRelease: 'Fix release',
  couldntCompleteThisAction: 'Couldn’t complete this action. Check the details and try again.',
  eachReportYourTime: 'Each report · your time',
  firstTry: 'First try',
  openInSentry: 'Open in Sentry',
  admin: 'Admin',
  reportsThatStoppedWork: 'Reports that stopped work come first, then the most recent.',
  show: 'Show',
  suggestion: 'Suggestion',
  whatWouldChange: 'What would change',
  theirExactWords: 'Their exact words',
  theSenderAskedToHear: 'The sender asked to hear when it is live.',
  theSenderDidNotAsk: 'The sender did not ask to hear back.',
  theSenderIsSent: 'The sender is sent one message once it is live, only if they asked to hear.',
  finishYouCanNow: 'Finish “You can now …” in the suggestion’s language',
  sortFilesByDate: 'sort files by date',
  tryItLink: '“Try it” link (optional, else the Brick’s page)',
  empty: { new: 'No new reports. When a Brick hits a wall, it lands here.', working: 'Nothing is being worked on.', fixed: 'Nothing is marked fixed yet.' } as Record<ReportTab, string>,
};
const AR: typeof EN = {
  stoppedWork: 'توقف العمل',
  workContinued: 'لم يتوقف العمل',
  earlierReport: 'بلاغ سابق',
  cameBack: 'عادت المشكلة',
  rising: 'يتزايد',
  retried: 'أعيدت المحاولة',
  version: 'الإصدار',
  lastSeen: 'آخر ظهور',
  last14Days: 'آخر ١٤ يومًا',
  brickReports: 'بلاغات Bricks',
  reportsWithdrawn: 'سُحبت البلاغات',
  firstSeen: 'أول ظهور',
  ownKey: 'بمفتاح خاص',
  linkedIssue: 'المهمة',
  fixLive: 'الإصلاح متاح',
  waitingForLiveVerification: 'بانتظار تأكيد الإصدار',
  openAnIssue: 'فتح مهمة',
  copied: 'تم النسخ',
  copyForAnAgent: 'نسخ للمساعد',
  workingOnIt: 'قيد العمل',
  markFixed: 'تم الإصلاح',
  backToNew: 'إعادة إلى جديد',
  theCountsChangedSince: 'تغيرت الأعداد منذ فتحت المسودة. راجعها ثم اضغط إنشاء مرة أخرى.',
  githubDidntAnswerPress: 'لم يرد GitHub. اضغط إنشاء مرة أخرى: لن تُفتح مهمة ثانية.',
  thisIssueIsAlready: 'المهمة قيد الإنشاء بالفعل. انتظر قليلًا ثم أعد المحاولة.',
  theIssueWasOpened: 'أُنشئت المهمة، لكن حالة البلاغ تغيرت فلم تُربط به: ',
  openTheIssue: 'فتح المهمة',
  thisIsExactlyWhat: 'هذا ما سيُنشر على GitHub بالضبط: رموز وأعداد فقط.',
  createTheIssue: 'إنشاء المهمة',
  cancel: 'إلغاء',
  couldntCreateItFrom: 'تعذر إنشاؤها من هنا. افتحها على GitHub ثم الصق رابطها.',
  openTheDraftOn: 'فتح المسودة على GitHub',
  issueLink: 'رابط المهمة',
  verifyAndLink: 'تحقق واربط',
  eachReportingOwnerIs: 'يُرسل إشعار واحد إلى كل مالك بعد التأكد من توفر الإصلاح، وقد يُعاد إرساله إذا ضاع تأكيد التسليم.',
  fixRelease: 'إصدار الإصلاح',
  couldntCompleteThisAction: 'تعذر إتمام العملية. تحقق من التفاصيل وحاول مجددًا.',
  eachReportYourTime: 'كل بلاغ · بتوقيتك',
  firstTry: 'المحاولة الأولى',
  openInSentry: 'فتح في Sentry',
  admin: 'الإدارة',
  reportsThatStoppedWork: 'البلاغات التي أوقفت العمل أولًا، ثم الأحدث.',
  show: 'عرض',
  suggestion: 'اقتراح',
  whatWouldChange: 'ما الذي سيتغير',
  theirExactWords: 'كلمات المرسل كما هي',
  theSenderAskedToHear: 'المرسل ينتظر أن يعرف عندما يصبح متاحًا.',
  theSenderDidNotAsk: 'المرسل لم يطلب أن يعرف.',
  theSenderIsSent: 'تُرسل رسالة واحدة إلى المرسل بعد التأكد من توفره، فقط إن طلب ذلك.',
  finishYouCanNow: 'أكمل: «يمكنك الآن …» بلغة الاقتراح',
  sortFilesByDate: 'ترتيب الملفات حسب التاريخ',
  tryItLink: 'رابط «جرّبه» (اختياري، وإلا تُفتح صفحة Brick)',
  empty: { new: 'لا توجد بلاغات هنا.', working: 'لا توجد بلاغات هنا.', fixed: 'لا توجد بلاغات هنا.' } as Record<ReportTab, string>,
};
/** Everything the case list, the case summary and the case page say, in the reader's language. */
export const screenWords = (ar: boolean) => (ar ? AR : EN);

import type { Level, ReportArea, ReportKind, ReportState, ReportTab } from '@/lib/brick-reports';

/** The words the Brick reports screens use, in one place. */
export const KIND_WORDS: Record<ReportKind, string> = { problem: 'Problem', cant_do: 'Can’t do', friction: 'Hard to use', idea: 'Idea' };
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

/** A count as the reader writes it: Arabic digits on an Arabic screen, like its days and hours. Versions and codes keep theirs. */
export const figure = (n: number, ar: boolean) => (ar ? n.toLocaleString('ar-SA') : String(n));

/** Arabic counts by its plural rules: none, one, two, a few (3-10), many (11-99), and the rest (100, 101...). `{n}` is the number. */
type ArabicForms = Record<Intl.LDMLPluralRule, string>;
const arabicRules = new Intl.PluralRules('ar');
const arabicCount = (n: number, forms: ArabicForms) => forms[arabicRules.select(n)].replace('{n}', figure(n, true));
const REPORTS_AR: ArabicForms = { zero: 'لا بلاغات مقبولة', one: 'بلاغ مقبول واحد', two: 'بلاغان مقبولان', few: '{n} بلاغات مقبولة', many: '{n} بلاغًا مقبولًا', other: '{n} بلاغ مقبول' };
const EVENTS_AR: ArabicForms = { zero: 'لا أحداث تشخيصية', one: 'حدث تشخيصي واحد', two: 'حدثان تشخيصيان', few: '{n} أحداث تشخيصية', many: '{n} حدثًا تشخيصيًا', other: '{n} حدث تشخيصي' };
const BRICKS_AR: ArabicForms = { zero: '{n} Bricks', one: 'Brick واحد', two: '{n} Bricks', few: '{n} Bricks', many: '{n} Bricks', other: '{n} Bricks' };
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
  cameBack: 'Problem returned',
  rising: 'Rising',
  retried: 'Retried',
  version: 'Version',
  lastSeen: 'Last seen',
  last14Days: 'Last 14 days',
  brickReports: 'Brick reports',
  reportsWithdrawn: 'This report was taken back.',
  firstSeen: 'First seen',
  ownKeyOf: (own: number, known: number) => `Reports using the owner’s key · ${own} of ${known}`,
  linkedIssue: 'Linked GitHub issue',
  fixLive: 'Fix live',
  waitingForLiveVerification: 'We haven’t confirmed the fix is live yet.',
  openAnIssue: 'Open an issue',
  copied: 'Copied',
  copyForAnAgent: 'Copy for an agent',
  workingOnIt: 'Start work',
  markFixed: 'Mark as fixed',
  backToNew: 'Move back to New',
  theCountsChangedSince: 'The counts changed. Review the updated draft, then select Create the issue.',
  githubDidntAnswerPress: 'GitHub didn’t respond. Select Create the issue again. We’ll reuse the existing issue if it was created.',
  thisIssueIsAlready: 'We’re creating the issue. Please wait.',
  theIssueWasOpened: 'The issue was created, but the report changed before we could link it. ',
  openTheIssue: 'Open the issue',
  thisIsExactlyWhat: 'This is what will appear publicly on GitHub.',
  createTheIssue: 'Create the issue',
  cancel: 'Cancel',
  couldntCreateItFrom: 'Create the issue on GitHub, then paste its link here.',
  openTheDraftOn: 'Open the draft on GitHub',
  issueLink: 'Issue link',
  verifyAndLink: 'Verify and link',
  eachReportingOwnerIs: 'When we confirm the fix is live, we notify the Brick owners who reported this in their own chat. They may receive it again if we don’t get confirmation of delivery.',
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
  empty: { new: 'No new reports. When a Brick reports a problem, you’ll see it here.', working: 'No reports in progress.', fixed: 'No reports marked as fixed yet.' } as Record<ReportTab, string>,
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
  reportsWithdrawn: 'سُحب هذا البلاغ.',
  firstSeen: 'أول ظهور',
  ownKeyOf: (own: number, known: number) => `بلاغات أُرسلت أثناء استخدام مفتاح المالك · ${figure(own, true)} من ${figure(known, true)}`,
  linkedIssue: 'المهمة المرتبطة على GitHub',
  fixLive: 'الإصلاح متاح',
  waitingForLiveVerification: 'لم نتأكّد بعد من إتاحة الإصلاح.',
  openAnIssue: 'فتح مهمة',
  copied: 'تم النسخ',
  copyForAnAgent: 'نسخ للمساعد',
  workingOnIt: 'بدء العمل',
  markFixed: 'وضع علامة «تم الإصلاح»',
  backToNew: 'إعادة إلى قائمة «جديد»',
  theCountsChangedSince: 'تغيّرت الأعداد. راجع المسودة المحدّثة، ثم اختر «إنشاء المهمة».',
  githubDidntAnswerPress: 'لم يستجب GitHub. اختر «إنشاء المهمة» مرة أخرى. سنستخدم المهمة نفسها إن كانت قد أُنشئت.',
  thisIssueIsAlready: 'جارٍ إنشاء المهمة. يُرجى الانتظار.',
  theIssueWasOpened: 'أُنشئت المهمة، لكن البلاغ تغيّر قبل أن نتمكّن من ربطها به. ',
  openTheIssue: 'فتح المهمة',
  thisIsExactlyWhat: 'هذا ما سيظهر للجميع على GitHub.',
  createTheIssue: 'إنشاء المهمة',
  cancel: 'إلغاء',
  couldntCreateItFrom: 'أنشئ المهمة على GitHub، ثم الصق رابطها هنا.',
  openTheDraftOn: 'فتح المسودة على GitHub',
  issueLink: 'رابط المهمة',
  verifyAndLink: 'تحقق واربط',
  eachReportingOwnerIs: 'بعد التأكّد من إتاحة الإصلاح، نُبلغ كل من أرسل البلاغ في محادثته الخاصة مع Brick الذي يملكه. وقد تصلهم الرسالة مرة أخرى إذا لم نتلقَّ تأكيد التسليم.',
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
  empty: { new: 'لا توجد بلاغات جديدة. عندما يُبلّغ Brick عن مشكلة، سيظهر البلاغ هنا.', working: 'لا توجد بلاغات قيد المتابعة.', fixed: 'لم تُوضع علامة «تم الإصلاح» على أي بلاغ بعد.' } as Record<ReportTab, string>,
};
/** Everything the case list, the case summary and the case page say, in the reader's language. */
export const screenWords = (ar: boolean) => (ar ? AR : EN);

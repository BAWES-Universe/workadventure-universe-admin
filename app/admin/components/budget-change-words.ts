import {
  artifactLimits,
  brickLimits,
  codeJobLimits,
  computerAllowanceLimit,
  fairUsageLimits,
  fileLimits,
  instantLimits,
  moneyLimits,
  replyLimits,
  shown,
  voiceServerLimits,
  type CodeJobLimitViews,
  type InstantLimitViews,
  type Limit,
} from './limits';
import { appLimitRows, computerSharedRows, speechRows, type MeterSettings } from './spending-limits';
import { FAIR_USAGE_RECOMMENDED, type ServerLimits } from '@/lib/bot-limit-values';
import type { VoiceLimits } from '@/lib/voice-limit-values';
import type { LimitChange } from '@/lib/budget/changes';
import type { WarnSettings } from '@/lib/budget/values';

/** One line of the Changes list: a limit, what it was and what it is now, in the words the Limits page uses. */
export interface ChangeLine {
  key: string;
  label: string;
  from: string;
  to: string;
  at: string;
  by: string | null;
}

const plain = (id: string, label: string, value: number | boolean, unit: string): Limit => ({
  id,
  label,
  hint: '',
  unit,
  value: Number(value),
  recommended: -1,
  options: typeof value === 'boolean' ? [{ value: Number(value), label: value ? 'On' : 'Off', meaning: '' }] : [],
});

/** The rows the Limits page would draw from one saved setting. */
function rowsOf(setting: LimitChange['setting'], values: unknown, ar: boolean): Limit[] {
  if (setting === 'bot-limits') {
    const v = values as ServerLimits;
    return [...replyLimits(v.universeAi), ...artifactLimits(v.artifacts), plain('guard', 'Say when nothing was saved', v.guard, ''), ...fileLimits(v.files), ...fairUsageLimits(v.fairUsage), ...brickLimits(v.bricks)];
  }
  if (setting === 'voice-limits') return voiceServerLimits(values as VoiceLimits, FAIR_USAGE_RECOMMENDED);
  if (setting === 'instant-limits') return instantLimits(values as InstantLimitViews);
  if (setting === 'code-job-limits') return codeJobLimits(values as CodeJobLimitViews);
  if (setting === 'budget-warnings') {
    const v = values as WarnSettings;
    return [plain('warnDays', 'Warn before something runs out', v.warnDays, 'days'), plain('urgentDays', 'Warn again before something runs out', v.urgentDays, 'days')];
  }
  const meter = values as MeterSettings;
  return [computerAllowanceLimit(meter.memberAllowanceMicros ?? null), ...moneyLimits(meter), ...appLimitRows(meter, null, ar), ...computerSharedRows(meter, ar), ...speechRows(meter, null, ar)];
}

// The history uses stable setting IDs so translated labels never change which values are compared.
const labelsAr: Record<string, string> = {
  warnDays: 'موعد التنبيه قبل نفاد الرصيد أو بلوغ الحد',
  urgentDays: 'موعد التنبيه الثاني قبل نفاد الرصيد أو بلوغ الحد',
  computerMonth: 'حصة الكمبيوتر الشهرية لكل عضو',
  rolloutBudget: 'ميزانية المنح',
  guard: 'الإبلاغ عند عدم حفظ أي شيء',
  reply: 'أطول رد',
  steps: 'الخطوات في الرد الواحد',
  room: 'المساحة المتاحة للعمل في الرد الواحد',
  continue: 'استكمال الرد عند انقطاعه',
  memory: 'الرسائل التي يتذكرها',
  read: 'ما يقرؤه من صفحة أو ملف',
  recentFiles: 'أحدث الملفات التي يراها',
  results: 'الملفات في نتيجة البحث الواحدة',
  part: 'ما يقرؤه من ملف سابق',
  wait: 'مدة انتظار الذكاء الاصطناعي',
  size: 'حجم النسخة الواحدة',
  versions: 'النسخ المحفوظة',
  save: 'مهلة الحفظ',
  media: 'الوسائط المضافة في عملية حفظ واحدة',
  mediaFiles: 'الملفات في عمل واحد',
  text: 'النص المحفوظ من ملف',
  findable: 'مدة بقاء الملفات متاحة للبحث',
  drive: 'مساحة Drive لكل شخص',
  guestDays: 'مدة حفظ ملفات الضيوف',
  zipTotalMb: 'حجم ملفات ZIP مجتمعة بعد فك الضغط',
  zipFileMb: 'حجم ملف واحد داخل ZIP',
  signedIn: 'الردود للشخص المسجّل دخوله',
  guest: 'الردود لكل ضيف',
  guestPool: 'ردود Brick لجميع الضيوف',
  undoDays: 'مدة استعادة Brick بعد حذفه',
  offerAfter: 'تكرار المهمة قبل اقتراح Brick لها',
  guestReplies: 'ردود Brick المخصص للضيوف لكل ضيف',
  universePool: 'ردود Brick المخصص للضيوف لجميع ضيوف العالم',
  visitEndsMinutes: 'مدة بقاء Brick الزائر بعد مغادرة صاحبه',
  metExpiresDays: 'مهلة بدء محادثة بعد مقابلة Brick',
  itemsPerPerson: 'الأهداف والمهام الجارية لكل شخص',
  shortestRepeat: 'أقصر مهلة بين تشغيلين لهدف أو مهمة',
  runsPerDay: 'مرات تشغيل الأهداف والمهام يوميًا لكل شخص',
  longestRun: 'أطول مدة للتشغيل الواحد',
  computerWait: 'مدة انتظار الكمبيوتر لتسلّم الشخص المهمة',
  coldStorageDays: 'مدة الخمول قبل تخزين الكمبيوتر',
  pausedSignInsHours: 'مدة حفظ تسجيلات الدخول للمهمة المتوقفة مؤقتًا',
  computerSteps: 'الخطوات المحفوظة في نشاط مهمة الكمبيوتر',
  newPerHour: 'وحدات Brick الجديدة لكل شخص في الساعة',
  scheduledCardWait: 'مهلة الرد على بطاقة هدف أو مهمة',
  snooze: 'مدة تأجيل التذكير',
  failuresBeforeTelling: 'مرات الإخفاق المتتالية قبل إبلاغ الشخص',
  goalsShare: 'حصة الأهداف والمهام من الاستخدام',
  keyFormMinutes: 'مدة فتح نموذج المفتاح الآمن',
  keyTries: 'محاولات إدخال المفتاح في النموذج الواحد',
  keyCallSeconds: 'مهلة طلب التطبيق المتصل بمفتاح',
  keyAnswerKb: 'حجم الجزء المقروء من رد التطبيق',
  keyCallsPlatform: 'عمليات الدفع والتحقق منها للجميع في الساعة',
  checkoutsPerVisitor: 'عمليات الدفع لكل زائر في الساعة',
  checkoutsPerPage: 'عمليات الدفع لكل صفحة في الساعة',
  checkoutsPerOwner: 'عمليات الدفع لكل مالك في الساعة',
  checkoutOpenHours: 'مهلة إتمام الدفع',
  latePaymentHours: 'مدة احتساب المدفوعات المتأخرة',
  paymentCheckSeconds: 'مهلة التحقق مجددًا من الدفعة نفسها',
  paymentLooksPerOwner: 'طلبات التحقق من الدفع لكل مالك في الساعة',
  appsPerBot: 'التطبيقات المتاحة لكل Brick',
  sharedUsesEveryone: 'الاستخدام اليومي للتطبيق المشترك للجميع',
  sharedUsesPerPerson: 'الاستخدام اليومي للتطبيق المشترك لكل شخص',
  sharedTriesPerHour: 'محاولات استخدام تطبيق مشترك في الساعة',
  sharedRetries: 'مرات تكرار الطلب نفسه',
  sharedJobsAtOnce: 'المهام المتزامنة في التطبيق المشترك',
  sharedJobMinutes: 'مدة احتساب المهمة المشتركة ضمن المهام الجارية',
  templateList: 'القوالب في كل قائمة قصيرة',
  computerFiles: 'الملفات التي تسلّمها مهمة كمبيوتر مكتملة',
  computerFileMb: 'أكبر ملف تسلّمه مهمة كمبيوتر',
  turnSeconds: 'أطول مداخلة صوتية',
  replyCharacters: 'أطول ردّ منطوق',
  replySeconds: 'أطول مدة للردّ',
  listenMinutesPerDay: 'مدة الاستماع يوميًا',
  followUpSeconds: 'مهلة مواصلة الحديث دون ذكر اسم Brick',
  voicesShownFirst: 'الأصوات التي تظهر أولًا',
  textReserveShare: 'الردود المخصصة للنص',
  guestVoiceReplies: 'الردود الصوتية لكل ضيف',
  longestNoteSeconds: 'أطول ملاحظة صوتية',
  noteMinutesPerPerson: 'مدة الملاحظات الصوتية المسموعة لكل شخص',
  guestNoteMinutesPerGuest: 'مدة الملاحظات الصوتية المسموعة لكل ضيف',
  guestNoteMinutesPerUniverse: 'مدة الملاحظات الصوتية المسموعة لضيوف العالم',
  notesAtOnce: 'الملاحظات الصوتية المسموعة في وقت واحد',
  noteMinutesPerHour: 'مدة الملاحظات الصوتية المسموعة في الساعة',
  maxRunMicros: 'أقصى تكلفة لتشغيل واحد لتطبيق فوري',
  exposureCeilingMicros: 'أقصى تكلفة شهرية للتطبيقات الفورية',
  pauseFailureRateBps: 'نسبة الإخفاق التي توقف التشغيل',
  pauseMinRuns: 'أقل عدد من مرات التشغيل قبل التوقف',
  goodwillBudgetMicros: 'الحد الشهري للتعويضات',
  goodwillMaxMicros: 'أقصى تعويض للتشغيل الواحد',
  goodwillPerPersonPerMonth: 'التعويضات لكل شخص في الشهر',
  markupBps: 'نسبة الزيادة على التكلفة',
  maxRunsPerQuestion: 'مرات التشغيل لكل سؤال',
  sentWaitMinutes: 'مهلة متابعة التشغيل دون رد',
  unclearWaitMinutes: 'مدة متابعة التشغيل غير المؤكد',
  unreachableWaitMinutes: 'مهلة تعذّر قراءة سجلّ الخدمة',
  chargeWaitMinutes: 'مدة انتظار تكلفة الخدمة',
  pauseWindowMinutes: 'فترة احتساب الإخفاقات',
  maxSeconds: 'مدة المهمة البرمجية الواحدة',
  maxCells: 'مرات تشغيل الشيفرة في مهمة واحدة',
  maxCodeBytes: 'حجم الشيفرة في التشغيل الواحد',
  maxInputBytes: 'حجم البيانات المدخلة للمهمة',
  maxOutputBytes: 'حجم الملفات المحفوظة من المهمة',
  maxOutputFiles: 'عدد الملفات المحفوظة من المهمة',
  maxResultChars: 'المخرجات النصية المرسلة',
  maxReads: 'قراءات التطبيقات لكل مهمة',
  atOncePerPerson: 'المهام البرمجية المتزامنة لكل شخص',
  atOnceAll: 'المهام البرمجية المتزامنة للجميع',
  jobsPerPersonPerDay: 'المهام البرمجية اليومية لكل شخص',
  keepDays: 'مدة حفظ ناتج المهمة النصي',
  maxKeptBytesPerPerson: 'مساحة ملفات النتائج لكل شخص',
  maxAnswerBytes: 'أكبر ردّ تطبيق يصل إلى Brick',
  waitSeconds: 'مدة انتظار النتيجة',
};

const unitsAr: Record<string, string> = {
  Bricks: 'وحدة Brick', apps: 'تطبيق', asks: 'طلب', characters: 'حرف', checkouts: 'عملية دفع', days: 'يوم',
  files: 'ملف', 'goals and tasks': 'هدف ومهمة', hours: 'ساعة', jobs: 'مهمة', megabytes: 'ميغابايت', messages: 'رسالة',
  minutes: 'دقيقة', notes: 'ملاحظة', replies: 'ردّ', requests: 'طلب', runs: 'تشغيل', seconds: 'ثانية', steps: 'خطوة',
  templates: 'قالب', times: 'مرة', tokens: 'رمز', tries: 'محاولة', uses: 'استخدام', versions: 'نسخة', voices: 'صوت',
  calls: 'مكالمة', reads: 'قراءة', cells: 'تشغيل', 'give-backs': 'تعويض',
};

/** The choices that are words, not a number of something: "Always" saved as 0 is not "0 days". */
const wordsAr: Record<string, string> = { Always: 'دائمًا', Never: 'أبدًا', None: 'لا شيء', 'All of them': 'الكل', 'No limit': 'بلا حد' };

function changeValue(row: Limit, ar: boolean) {
  if (!ar || row.unset) return shown(row, row.value, ar);
  const word = wordsAr[row.options.find((option) => option.value === row.value)?.label ?? ''];
  if (word) return word;
  if (row.unit === 'dollars' || row.unit === 'percent') return shown(row, row.value, ar);
  if (row.id === 'textReserveShare') return `ردّ واحد من كل ${row.value}`;
  if (row.id === 'guard') return row.value ? 'مفعّل' : 'غير مفعّل';
  return `${row.value.toLocaleString('en')} ${unitsAr[row.unit] ?? row.unit}`;
}

/** Every limit that differs between before and after, newest save first. A save that changed nothing anyone sees gives no line. */
export function changeLines(changes: LimitChange[], ar = false): ChangeLine[] {
  return changes.flatMap((change) => {
    const before = new Map(rowsOf(change.setting, change.before, ar).map((row) => [row.id, { value: row.value, words: changeValue(row, ar) }]));
    return rowsOf(change.setting, change.after, ar).flatMap((row) => {
      const prior = before.get(row.id);
      let from = prior?.words;
      let to = changeValue(row, ar);
      // Two values can round to the same words: then both are written with as many digits as tell them apart
      if (prior && from === to && prior.value !== row.value) {
        const write = (value: number, digits?: number) => value.toLocaleString('en', { maximumFractionDigits: digits });
        let digits = 4;
        while (digits < 20 && write(prior.value, digits) === write(row.value, digits)) digits += 1;
        from = prior.words.replace(write(prior.value), write(prior.value, digits));
        to = to.replace(write(row.value), write(row.value, digits));
      }
      const code = change.setting === 'code-job-limits';
      const label = !ar || (change.setting === 'meter' && !['computerMonth', 'rolloutBudget'].includes(row.id)) ? row.label
        : code && row.id === 'exposureCeilingMicros' ? 'أقصى تكلفة شهرية لمهام البرمجة'
        : labelsAr[row.id] ?? row.label;
      return from === undefined || from === to ? [] : [{ key: `${change.id}:${row.id}`, label, from, to, at: change.at, by: change.by }];
    });
  });
}

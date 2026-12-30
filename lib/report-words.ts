/**
 * What a report's reason code says in plain words, in English and Arabic: the headline on the Brick reports screens, the sentence under it,
 * and the title of the issue draft. Fixed words only (no words from a chat or a tool's answer), safe to import in the browser.
 */

/** [English, Arabic] */
type Pair = [string, string];

/** What the Brick was doing when the step failed, by tool. */
const DOING: Record<string, Pair> = {
  offer_app: ['offering an App', 'عرض تطبيق'],
  use_computer: ['starting a computer job', 'بدء مهمة على الكمبيوتر'],
  computer_jobs: ['reading its computer jobs', 'قراءة مهام الكمبيوتر'],
  pause_computer_job: ['pausing a computer job', 'إيقاف مهمة الكمبيوتر مؤقتًا'],
  resume_computer_job: ['resuming a computer job', 'استئناف مهمة الكمبيوتر'],
  computer_job_first: ['moving a computer job first', 'تقديم مهمة على الكمبيوتر'],
  cancel_computer_job: ['cancelling a computer job', 'إلغاء مهمة الكمبيوتر'],
  stop_computer: ['turning the computer off', 'إيقاف تشغيل الكمبيوتر'],
  tell_computer_job: ['sending a note to a computer job', 'إرسال ملاحظة إلى مهمة الكمبيوتر'],
  make_artifact: ['making a page', 'إنشاء صفحة'],
  change_artifact: ['changing a page', 'تعديل صفحة'],
  read_artifact: ['opening a page it made', 'فتح صفحة أنشأها'],
  list_artifacts: ['listing its pages', 'عرض قائمة صفحاته'],
  set_reminder: ['setting a reminder', 'ضبط تذكير'],
  my_tasks: ['reading its tasks', 'قراءة مهامه'],
  change_task: ['changing a task', 'تعديل مهمة'],
  keep_workdays: ['setting workdays', 'ضبط أيام العمل'],
  set_briefing: ['setting a briefing', 'ضبط الموجز'],
  set_watch: ['setting a watch', 'ضبط المتابعة'],
  set_goal: ['setting a goal', 'ضبط هدف'],
  find_files: ['finding files', 'البحث عن ملفات'],
  open_file: ['opening a file', 'فتح ملف'],
  send_again: ['sending a file again', 'إعادة إرسال ملف'],
  start_file_review: ['reviewing a file', 'مراجعة ملف'],
  keep_review_note: ['reviewing a file', 'مراجعة ملف'],
  finish_file_review: ['reviewing a file', 'مراجعة ملف'],
  read_file_review: ['reviewing a file', 'مراجعة ملف'],
  make_file: ['making a file', 'إنشاء ملف'],
  ask_for_key: ['asking for a key', 'طلب مفتاح'],
  take_payments_on_page: ['adding payments to a page', 'إضافة الدفع إلى صفحة'],
  make_brick: ['making a Brick', 'إنشاء Brick'],
  suggest_brick: ['suggesting a Brick', 'اقتراح Brick'],
  what_i_remember: ['reading its memory', 'قراءة ذاكرته'],
  forget_memory: ['forgetting a memory', 'حذف ذكرى'],
  read_web_page: ['reading a web page', 'قراءة صفحة ويب'],
  read_page: ['reading a web page', 'قراءة صفحة ويب'],
  web_search: ['searching the web', 'البحث في الويب'],
  search_web: ['searching the web', 'البحث في الويب'],
  generate_image: ['making a picture', 'إنشاء صورة'],
  other: ['using a tool', 'استخدام أداة'],
};

/** `short` follows "X: " in a headline; `long` follows "While doing X, " in a sentence and says who did what. */
const FAILURES: Record<string, { short: Pair; long: Pair }> = {
  failed: { short: ['failed', 'فشل'], long: ['the step failed', 'فشلت الخطوة'] },
  signed_out: { short: ['needs a new sign-in', 'يلزم تسجيل الدخول من جديد'], long: ['a new sign-in was needed', 'لزم تسجيل الدخول من جديد'] },
  timed_out: { short: ['took too long', 'استغرق وقتًا طويلًا'], long: ['the step took too long', 'استغرقت الخطوة وقتًا طويلًا'] },
  not_allowed: { short: ['not allowed', 'غير مسموح'], long: ['the step was not allowed', 'لم تكن الخطوة مسموحة'] },
  no_result: { short: ['gave nothing back', 'بلا نتيجة'], long: ['the step gave nothing back', 'لم ترجع الخطوة أي نتيجة'] },
  missing_ability: { short: ['can’t do it yet', 'غير ممكن بعد'], long: ['the Brick found it can’t do that yet', 'تبين أن Brick لا يمكنه ذلك بعد'] },
  corrected: { short: ['person was unhappy', 'لم يرضَ الشخص'], long: ['the person corrected the Brick', 'صحّح الشخص ما فعله Brick'] },
  idea: { short: ['idea', 'فكرة'], long: ['the Brick had an idea', 'خطرت لـ Brick فكرة'] },
  repeated: { short: ['repeated an alert', 'كرر تنبيهًا'], long: ['the Brick repeated an alert', 'كرر Brick تنبيهًا'] },
};

const AREAS: Record<string, Pair> = {
  apps: ['Apps', 'التطبيقات'],
  computer: ['Computer', 'الكمبيوتر'],
  pages: ['Pages', 'الصفحات'],
  chat: ['Chat', 'المحادثة'],
  voice: ['Voice', 'الصوت'],
  map: ['Map', 'الخريطة'],
  memory: ['Memory', 'الذاكرة'],
  files: ['Files', 'الملفات'],
  credit: ['Credit', 'الرصيد'],
  tasks: ['Checks and goals', 'الفحوصات والأهداف'],
  other: ['Other', 'أخرى'],
};

/** The codes that have their own words. `{app}` is the App's public name, or "An App". */
const CODES: Record<string, { headline: Pair; sentence: Pair }> = {
  stale_job: {
    headline: ['Computer returned an earlier job', 'أعاد الكمبيوتر مهمة سابقة'],
    sentence: ['The computer returned a finished job instead of starting a new one. No new job ran.', 'أعاد الكمبيوتر مهمة منتهية بدلًا من بدء مهمة جديدة. لم تُشغَّل مهمة جديدة.'],
  },
  start_failed: {
    headline: ['Computer couldn’t start a job', 'تعذر بدء مهمة على الكمبيوتر'],
    sentence: ['The Brick asked for a computer job and it did not start.', 'طلب Brick مهمة على الكمبيوتر ولم تبدأ.'],
  },
  start_expired: {
    headline: ['Job waited too long to start', 'انتهت مهلة بدء المهمة'],
    sentence: ['The time to start the job ran out.', 'انتهت المهلة المحدّدة لبدء المهمة.'],
  },
  start_unknown: {
    headline: ['The computer didn’t confirm whether the job started', 'لم يؤكّد الكمبيوتر ما إذا كانت المهمة قد بدأت'],
    sentence: ['The computer never confirmed whether the job had started.', 'لم يؤكد الكمبيوتر ما إذا كانت المهمة قد بدأت.'],
  },
  page_read_failed: {
    headline: ['Page couldn’t be read', 'تعذرت قراءة الصفحة'],
    sentence: ['The Brick tried to read a web page and could not.', 'حاول Brick قراءة صفحة ويب ولم يتمكن.'],
  },
  app_failed: {
    headline: ['A step using {app} failed', 'تعذّر تنفيذ خطوة باستخدام {app}'],
    sentence: ['The Brick couldn’t finish that step.', 'لم يتمكّن Brick من إكمال تلك الخطوة.'],
  },
  app_http_400: {
    headline: ['{app} rejected the request', 'رفض {app} الطلب'],
    sentence: ['{app} refused what the Brick sent.', 'رفض {app} ما أرسله Brick.'],
  },
  app_rate_limited: {
    headline: ['{app} asked to try later', 'طلب {app} المحاولة لاحقًا'],
    sentence: ['{app} had too many requests and asked the Brick to try later.', 'تلقى {app} طلبات كثيرة وطلب من Brick المحاولة لاحقًا.'],
  },
  app_signed_out: {
    headline: ['{app} needs a new sign-in', 'يلزم تسجيل الدخول إلى {app} من جديد'],
    sentence: ['The Brick couldn’t use {app} because it was signed out.', 'تعذّر على Brick استخدام التطبيق {app} لأنّه لم يعد مسجّل الدخول إليه.'],
  },
  app_timed_out: {
    headline: ['{app} took too long to respond', 'تأخرت استجابة {app}'],
    sentence: ['{app} did not answer in time.', 'لم يرد {app} في الوقت المناسب.'],
  },
  make_artifact_cut_off: {
    headline: ['Making a page: cut off', 'إنشاء صفحة: انقطع'],
    sentence: ['The reply reached the longest length allowed before the page was finished.', 'بلغ الرد أقصى طول مسموح قبل اكتمال الصفحة.'],
  },
  change_artifact_cut_off: {
    headline: ['Changing a page: cut off', 'تعديل صفحة: انقطع'],
    sentence: ['The reply reached the longest length allowed before the change was finished.', 'بلغ الرد أقصى طول مسموح قبل اكتمال التعديل.'],
  },
  make_artifact_unconfirmed: {
    headline: ['Making a page: save not confirmed', 'إنشاء صفحة: لم يتأكد الحفظ'],
    sentence: ['The Brick couldn’t confirm that the page was saved.', 'لم يتمكن Brick من التأكد من حفظ الصفحة.'],
  },
  change_artifact_unconfirmed: {
    headline: ['Changing a page: save not confirmed', 'تعديل صفحة: لم يتأكد الحفظ'],
    sentence: ['The Brick couldn’t confirm that the change was saved.', 'لم يتمكن Brick من التأكد من حفظ التعديل.'],
  },
  make_file_cut_off: {
    headline: ['Making a file: cut off', 'إنشاء ملف: انقطع'],
    sentence: ['The reply reached the longest length allowed before the file was finished.', 'بلغ الرد أقصى طول مسموح قبل اكتمال الملف.'],
  },
  none_repeated: {
    headline: ['A check repeated an alert', 'كرر الفحص تنبيهًا'],
    sentence: ['A check sent the same alert more than once.', 'أرسلت المتابعة التنبيه نفسه أكثر من مرة.'],
  },
};

export interface WordsOf {
  code: string;
  /** The closed tool name (`app` for any App). */
  tool: string;
  failure: string;
  area: string;
  appName?: string | null;
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** An App with no public name is "an App", with its capital only where it starts the line. */
const named = (template: string, appName: string | null | undefined, ar: boolean) =>
  template.replace('{app}', (_, at: number) => appName ?? (ar ? 'أحد التطبيقات' : at === 0 ? 'An App' : 'an App'));

export function reportHeadline({ code, tool, failure, area, appName }: WordsOf, ar = false): string {
  const at = ar ? 1 : 0;
  const app = appName ?? (ar ? 'أحد التطبيقات' : 'An App');
  if (CODES[code]) return named(CODES[code].headline[at], appName, ar);
  const how = (FAILURES[failure] ?? FAILURES.failed).short[at];
  // No step ran ("none"): the area says what it was about
  const what = tool === 'app' ? app : DOING[tool] ? capital(DOING[tool][at]) : (AREAS[area] ?? AREAS.other)[at];
  return `${what}: ${how}`;
}

/** A part of the product by its name ("Pages"), as the list's filters and rows say it. */
export const areaName = (area: string, ar = false): string => (AREAS[area] ?? AREAS.other)[ar ? 1 : 0];

/** What was being done, with no outcome: "Making a page", an App's name, or the area when no step ran. */
export function reportDoing({ tool, area, appName }: Pick<WordsOf, 'tool' | 'area' | 'appName'>, ar = false): string {
  const at = ar ? 1 : 0;
  if (tool === 'app') return appName ?? (ar ? 'أحد التطبيقات' : 'An App');
  return DOING[tool] ? capital(DOING[tool][at]) : (AREAS[area] ?? AREAS.other)[at];
}

export function reportSentence({ code, tool, failure, appName }: WordsOf, ar = false): string {
  const at = ar ? 1 : 0;
  const app = appName ?? (ar ? 'أحد التطبيقات' : 'an App');
  if (CODES[code]) return capital(named(CODES[code].sentence[at], appName, ar));
  const how = (FAILURES[failure] ?? FAILURES.failed).long[at];
  if (tool === 'app') return ar ? `أثناء استخدام ${app}، ${how}.` : `While using ${app}, ${how}.`;
  if (!DOING[tool]) return '';
  if (failure === 'timed_out') return ar ? `استغرقت خطوة ${DOING[tool][1]} وقتًا أطول من اللازم.` : `${capital(DOING[tool][0])} took too long.`;
  return ar ? `أثناء ${DOING[tool][1]}، ${how}.` : `While ${DOING[tool][0]}, ${how}.`;
}

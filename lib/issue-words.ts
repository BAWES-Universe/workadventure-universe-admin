/**
 * The words of the Issues page: each issue's title and cause in plain words, made from its fixed code and counts. Used by the screens and,
 * in English only, by the draft a GitHub issue is opened with.
 */
import { PAGES_WAITING, type Issue, type IssueDetail } from './issue-types';
import { backupSentence, titled } from './backup-words';

type Words = { title: string; titleAr: string; cause: string; causeAr: string };

const people = (n: number | null) => (n === 1 ? '1 person' : `${n ?? 0} people`);
/** "2 people" in Arabic, on its own (after "عن" the form below is used). */
export const peopleCountAr = (n: number) => (n === 1 ? 'شخص واحد' : n === 2 ? 'شخصان' : n <= 10 ? `${n} أشخاص` : `${n} شخصًا`);
const peopleAr = (n: number | null) => (n === 1 ? 'شخص واحد' : n === 2 ? 'شخصين' : `${n ?? 0} أشخاص`);

const LIMIT: Record<string, [string, string]> = {
  person: ['They used all of one person’s monthly share.', 'استُخدمت الحصة الشهرية لشخص واحد كاملة.'],
  month: ['Everyone’s monthly budget was used up.', 'نفدت الميزانية الشهرية للجميع.'],
  not_set: ['A monthly limit is empty, so nothing is let through.', 'أحد الحدود الشهرية فارغ، فلا يمر شيء.'],
};

const COMPUTER: Record<string, [string, string]> = {
  pool: ['The computer budget was full.', 'ميزانية الكمبيوتر كانت ممتلئة.'],
  allowance: ['The person’s monthly computer share was used up.', 'نفدت حصة الشخص الشهرية للكمبيوتر.'],
  rule: ['A spending rule the person set did not let it carry on.', 'قاعدة إنفاق وضعها الشخص لم تسمح لها بالمتابعة.'],
  paused_allowance: ['The person’s monthly computer share is used up.', 'نفدت حصة الشخص الشهرية للكمبيوتر.'],
  paused_rule: ['A spending rule the person set was reached.', 'بلغت المهمة قاعدة إنفاق وضعها الشخص.'],
  waiting_pool: ['The computer budget is full.', 'ميزانية الكمبيوتر ممتلئة.'],
  waiting_allowance: ['The person’s monthly computer share is used up.', 'نفدت حصة الشخص الشهرية للكمبيوتر.'],
  own_provider: ['The person’s own AI key refused the call.', 'رفض مفتاح الذكاء الخاص بالشخص الطلب.'],
  provider_key_ours: ['The AI provider refused Universe’s key or model.', 'رفض مزود الذكاء مفتاح Universe أو النموذج.'],
  provider_5xx: ['The AI provider had an error.', 'حدث خطأ عند مزود الذكاء.'],
  provider_429: ['The AI provider was too busy.', 'كان مزود الذكاء مشغولًا جدًا.'],
  provider_403: ['The AI provider refused the call.', 'رفض مزود الذكاء الطلب.'],
  stream_cut: ['The AI’s answer was cut off.', 'انقطع رد الذكاء.'],
  timeout_no_output: ['The AI did not answer in time.', 'لم يرد الذكاء في الوقت المحدد.'],
  timeout_after_output: ['The AI stopped answering part way.', 'توقف رد الذكاء في منتصفه.'],
  fieldless_400: ['The AI provider turned the request down without saying why.', 'رفض مزود الذكاء الطلب دون ذكر السبب.'],
  field_job_set: ['The AI provider turned down a setting of the job.', 'رفض مزود الذكاء أحد إعدادات المهمة.'],
  field_relay_set: ['The AI provider turned down a setting Universe sent.', 'رفض مزود الذكاء إعدادًا أرسله Universe.'],
  relay_down: ['The computer could not use Universe’s AI connection.', 'لم يستطع الكمبيوتر استخدام اتصال الذكاء في Universe.'],
  relay_unreachable: ['The computer could not reach Universe’s AI connection.', 'لم يصل الكمبيوتر إلى اتصال الذكاء في Universe.'],
  route_unknown: ['There was no AI route for the job.', 'لا يوجد مسار ذكاء لهذه المهمة.'],
  authorize_failed: ['The job’s AI call could not be authorized.', 'تعذر اعتماد طلب الذكاء للمهمة.'],
  key_decrypt_failed: ['A saved key could not be read.', 'تعذرت قراءة مفتاح محفوظ.'],
  unanswered: ['It waited for the person and nobody answered.', 'انتظرت الشخص ولم يرد أحد.'],
  unknown: ['It failed and no cause was saved.', 'فشلت ولم يُحفظ السبب.'],
};

/** What happened to the jobs of a cause; any other cause is a failure. */
const JOBS: Record<string, [string, string]> = {
  pool: ['Computer jobs stopped', 'توقفت مهام الكمبيوتر'],
  allowance: ['Computer jobs stopped', 'توقفت مهام الكمبيوتر'],
  rule: ['Computer jobs stopped', 'توقفت مهام الكمبيوتر'],
  paused_allowance: ['Computer jobs paused', 'مهام الكمبيوتر متوقفة مؤقتًا'],
  paused_rule: ['Computer jobs paused', 'مهام الكمبيوتر متوقفة مؤقتًا'],
  waiting_pool: ['Computer jobs waiting', 'مهام الكمبيوتر تنتظر'],
  waiting_allowance: ['Computer jobs waiting', 'مهام الكمبيوتر تنتظر'],
};

const AI: Record<string, [string, string]> = {
  key_turned_down: ['The AI provider turned the key down.', 'رفض مزود الذكاء المفتاح.'],
  out_of_credit: ['The AI key is out of credit.', 'نفد رصيد مفتاح الذكاء.'],
  model_not_found: ['The provider no longer has the chosen model.', 'لم يعد النموذج المختار متاحًا عند المزود.'],
  model_refused: ['The model refused the request.', 'رفض النموذج الطلب.'],
  model_no_tools: ['The model can’t use Apps or tools.', 'النموذج لا يستطيع استخدام التطبيقات أو الأدوات.'],
  too_long: ['The conversation was too long for the model.', 'المحادثة أطول مما يقبله النموذج.'],
  busy: ['The AI provider was busy or did not answer.', 'كان مزود الذكاء مشغولًا أو لم يرد.'],
  cut_off: ['The answer was cut off.', 'انقطع الرد.'],
  other: ['The AI call failed for another reason.', 'فشل طلب الذكاء لسبب آخر.'],
  unsaved: ['No cause was saved for these.', 'لم يُحفظ سبب لهذه.'],
};

const REPLIES: Record<string, [string, string]> = {
  'universe-ai': ['A person used all their Universe AI replies for now.', 'استخدم شخص كل ردود Universe AI المتاحة له حاليًا.'],
  guest: ['A guest used all their replies for now.', 'استخدم ضيف كل ردوده المتاحة حاليًا.'],
  guests: ['A Brick’s shared replies for guests ran out.', 'نفدت ردود الضيوف المشتركة لأحد Bricks.'],
  bot: ['A Brick reached the limit its maker set.', 'بلغ أحد Bricks الحد الذي وضعه صاحبه.'],
};

const CHECK: Record<string, [string, string]> = {
  no_ai: ['The Brick has no AI set up.', 'ليس للـ Brick ذكاء معدّ.'],
  key_turned_down: ['The Brick’s AI would not let it in.', 'لم يسمح ذكاء الـ Brick بالدخول.'],
  ask_turned_down: ['The Brick’s AI turned the request down.', 'رفض ذكاء الـ Brick الطلب.'],
  no_result: ['It ended without a result: it ran out of steps or the AI never finished.', 'انتهى دون نتيجة: نفدت خطواته أو لم يُنهه الذكاء.'],
  incomplete: ['Brick couldn’t check everything.', 'لم يستطع Brick فحص كل شيء.'],
  no_chat: ['Brick could not find its chat with the person.', 'لم يجد Brick محادثته مع الشخص.'],
  not_allowed: ['The person may not message this Brick now.', 'لا يمكن للشخص مراسلة هذا الـ Brick الآن.'],
  timed_out: ['It did not finish in time.', 'لم ينته في الوقت المحدد.'],
  not_taken: ['Nothing picked it up in time.', 'لم يبدأ تنفيذه في الوقت المحدد.'],
  no_room: ['No room was left in the usage for goals and tasks.', 'لم يبق مجال في الاستخدام للأهداف والمهام.'],
  daily_runs: ['The day’s runs were used up.', 'نفدت مرات التشغيل لهذا اليوم.'],
  could_not: ['Brick said it couldn’t do it.', 'قال Brick إنه لم يستطع تنفيذه.'],
  unsaved: ['No cause was saved for these.', 'لم يُحفظ سبب لهذه.'],
};

const CODE_JOBS: Record<string, [string, string]> = {
  provider_ran_tools: ['The code service ran a tool Universe did not ask for, so a safety restriction may not be working. Check before turning them back on.', 'شغّلت خدمة البرمجة أداة لم يطلبها Universe، فقد لا يعمل أحد قيود الأمان. تحقق قبل إعادة تشغيلها.'],
  manual: ['They were paused by hand.', 'أُوقفت يدويًا.'],
};

const PAGES: Record<string, [string, string]> = {
  key_refused: ['The company refused the key.', 'رفضت الشركة المفتاح.'],
  no_money: ['The company says the account has no money.', 'تقول الشركة إن الحساب لا رصيد فيه.'],
  busy: ['The company is taking no more calls right now.', 'الشركة لا تستقبل مزيدًا من الطلبات الآن.'],
  company_error: ['The company had an error.', 'حدث خطأ عند الشركة.'],
  turned_down: ['The company turned the request down.', 'رفضت الشركة الطلب.'],
  no_answer: ['The company did not answer.', 'لم ترد الشركة.'],
  changed: ['The model was changed or removed while the check ran.', 'تغيّر النموذج أو أُزيل أثناء الفحص.'],
  unreadable: ['The model answered in a form Universe can’t read.', 'رد النموذج بصيغة لا يستطيع Universe قراءتها.'],
  wrong_model: ['A different model answered than the one chosen.', 'رد نموذج غير النموذج المختار.'],
  charged_more: ['The model charged more than its own price allows.', 'تقاضى النموذج أكثر مما يسمح به سعره.'],
  no_pictures: ['The pictures on the page could not be checked.', 'تعذر فحص الصور في الصفحة.'],
  inside: ['Something inside Universe failed before the check was saved.', 'حدث خلل داخل Universe قبل حفظ الفحص.'],
  other: ['The check failed for another reason.', 'فشل الفحص لسبب آخر.'],
  unsaved: ['No cause was saved for these.', 'لم يُحفظ سبب لهذه.'],
  model_stopped: ['It charged more than its own price allows, so it is not asked any more.', 'تقاضى أكثر مما يسمح به سعره، فلم يعد يُسأل.'],
  month_empty: ['No monthly amount is typed for checks, so nothing is checked.', 'لم يُكتب مبلغ شهري للفحوص، فلا يُفحص شيء.'],
  month_used: ['What is left of this month’s amount does not cover a check.', 'المتبقي من مبلغ هذا الشهر لا يغطي فحصًا.'],
  no_price: ['The model in use states no highest price, so it is not asked.', 'النموذج المستخدم لا يحدد أعلى سعر، فلا يُسأل.'],
  amount_unread: ['The monthly amount could not be read.', 'تعذرت قراءة المبلغ الشهري.'],
};

const VOICE: Record<string, [string, string]> = {
  timeout: ['The check took too long.', 'استغرق الفحص وقتًا أطول من اللازم.'],
  invalid_result: ['The model answered in a form Universe can’t read.', 'رد النموذج بصيغة لا يستطيع Universe قراءتها.'],
  unavailable: ['The check could not be made. The exact cause was not saved.', 'تعذر إجراء الفحص. لم يُحفظ السبب الدقيق.'],
  uncalibrated: ['The model in use has not passed its test.', 'النموذج المستخدم لم يجتز اختباره.'],
  key_refused: ['The company refused the key.', 'رفضت الشركة المفتاح.'],
  no_credit: ['The company says the account has no money.', 'تقول الشركة إن الحساب لا رصيد فيه.'],
  provider_busy: ['The company is taking no more calls right now.', 'الشركة لا تستقبل مزيدًا من الطلبات الآن.'],
  provider_error: ['The company had an error.', 'حدث خطأ عند الشركة.'],
  request_refused: ['The company turned the request down.', 'رفضت الشركة الطلب.'],
  no_answer: ['The company did not answer.', 'لم ترد الشركة.'],
  other_model: ['A different model answered than the one chosen.', 'رد نموذج غير النموذج المختار.'],
  model_changed: ['The model was changed or removed while the check ran.', 'تغيّر النموذج أو أُزيل أثناء الفحص.'],
  model_stopped: ['The model charged more than its own price allows, so it is not asked any more.', 'تقاضى النموذج أكثر مما يسمح به سعره، فلم يعد يُسأل.'],
  minute_limit: ['More voice checks came in one minute than the limit allows.', 'وصلت في دقيقة واحدة فحوص صوت أكثر مما يسمح به الحد.'],
  month_limit: ['What is left of this month’s amount does not cover a check.', 'المتبقي من مبلغ هذا الشهر لا يغطي فحصًا.'],
  amount_not_set: ['No monthly amount is typed for checks, so nothing is checked.', 'لم يُكتب مبلغ شهري للفحوص، فلا يُفحص شيء.'],
  books_busy: ['The limits could not be read in time, so nothing was sent.', 'تعذرت قراءة الحدود في الوقت المحدد، فلم يُرسل شيء.'],
  limit: ['A limit or a stopped model held the check back. Which one was not saved.', 'منع أحد الحدود أو نموذج موقوف إجراء الفحص. لم يُحفظ أيهما.'],
};

const word = (table: Record<string, [string, string]>, code: string, fallback: string) => table[code] ?? table[fallback];

export function issueWords(issue: Pick<Issue, 'source' | 'code' | 'people' | 'place' | 'quote' | 'ownKey' | 'backup' | 'headline' | 'sentence' | 'headlineAr' | 'sentenceAr'>): Words {
  const { source, code, people: count } = issue;
  if (source === 'limit') {
    const [product, reason] = code.split('_limit_');
    const speech = product === 'speech';
    const [cause, causeAr] = word(LIMIT, reason, 'month');
    // A stop where nobody is known (speech heard from an unnamed speaker) says no number rather than "0 people"
    return { title: `${speech ? 'Speech' : 'Apps'} stopped${count ? ` for ${people(count)}` : ''}`, titleAr: `توقف${speech ? ' الصوت' : 'ت التطبيقات'}${count ? ` عن ${peopleAr(count)}` : ''}`, cause, causeAr };
  }
  if (source === 'computer') {
    const [cause, causeAr] = word(COMPUTER, code, 'unknown');
    const [title, titleAr] = JOBS[code] ?? ['Computer jobs failed', 'فشلت مهام الكمبيوتر'];
    return { title, titleAr, cause, causeAr };
  }
  if (source === 'ai') {
    const [cause, causeAr] = word(AI, code, 'other');
    const own = issue.ownKey;
    return { title: `AI replies failed on ${own ? 'people’s own keys' : 'Universe AI'}`, titleAr: `فشلت ردود الذكاء على ${own ? 'مفاتيح الأشخاص' : 'Universe AI'}`, cause, causeAr };
  }
  if (source === 'replies') {
    const [cause, causeAr] = word(REPLIES, code, 'bot');
    return { title: 'Replies stopped at a limit', titleAr: 'توقفت الردود عند حد', cause, causeAr };
  }
  if (source === 'check') {
    const [cause, causeAr] = word(CHECK, code, 'could_not');
    return { title: 'Tasks and checks didn’t finish', titleAr: 'لم تكتمل المهام والفحوص', cause, causeAr };
  }
  if (source === 'codejobs') {
    const [cause, causeAr] = word(CODE_JOBS, code, 'manual');
    return { title: 'Code jobs stopped for everyone', titleAr: 'توقفت مهام البرمجة للجميع', cause, causeAr };
  }
  if (source === 'pages') {
    const [cause, causeAr] = word(PAGES, code.replace('_in_use', ''), 'other');
    if (code.startsWith('model_stopped')) return { title: 'A decision model was stopped', titleAr: 'أُوقف أحد نماذج القرار', cause, causeAr };
    if (PAGES_WAITING.includes(code)) return { title: 'Community pages are waiting for a check', titleAr: 'صفحات المجتمع تنتظر الفحص', cause, causeAr };
    return { title: 'Community page checks failed', titleAr: 'فشلت فحوص صفحات المجتمع', cause, causeAr };
  }
  if (source === 'voice') {
    const [cause, causeAr] = word(VOICE, code, 'unavailable');
    return { title: 'Voice checks failed', titleAr: 'فشلت فحوص الصوت', cause, causeAr };
  }
  if (source === 'backup' && issue.backup) {
    const name = titled(issue.backup.source);
    const late = code === 'late';
    const held = code === 'held';
    return {
      title: `${name} backup ${late ? 'is late' : held ? 'is held' : 'failed'}`,
      titleAr: late ? `تأخر النسخ الاحتياطي لـ ${name}` : held ? `النسخ الاحتياطي لـ ${name} محجوز` : `فشل النسخ الاحتياطي لـ ${name}`,
      cause: backupSentence(issue.backup.problem),
      causeAr: backupSentence(issue.backup.problem, true),
    };
  }
  if (source === 'player') {
    const place = issue.place ?? 'a room';
    const quote = issue.quote ? `“${issue.quote}”` : 'No comment was written.';
    return { title: `Player reported in ${place}`, titleAr: `بلاغ عن لاعب في ${place}`, cause: quote, causeAr: issue.quote ? quote : 'لم يُكتب تعليق.' };
  }
  return { title: issue.headline ?? 'Brick report', titleAr: issue.headlineAr ?? 'بلاغ Brick', cause: issue.sentence ?? '', causeAr: issue.sentenceAr ?? '' };
}

const UNITS: Record<Issue['source'], [string, string, string]> = {
  limit: ['time', 'times', 'مرة'],
  computer: ['job', 'jobs', 'مهمة'],
  ai: ['reply', 'replies', 'رد'],
  replies: ['time', 'times', 'مرة'],
  check: ['run', 'runs', 'تشغيل'],
  codejobs: ['stop', 'stops', 'إيقاف'],
  backup: ['time', 'times', 'مرة'],
  pages: ['try', 'tries', 'محاولة'],
  voice: ['check', 'checks', 'فحص'],
  player: ['report', 'reports', 'بلاغ'],
  brick: ['report', 'reports', 'بلاغ'],
};

/** "5 jobs · 3 people", without the time. A limit's title already says how many people, and a Brick report never counts them. */
export function issueCounts(issue: Pick<Issue, 'source' | 'code' | 'times' | 'people' | 'bricks' | 'pages'>, ar = false): string {
  const [one, many, arabic] = UNITS[issue.source];
  const pages = issue.pages ? (ar ? `${issue.pages} صفحة` : issue.pages === 1 ? '1 page' : `${issue.pages} pages`) : null;
  // Pages that wait have not been tried, so only they are counted
  const parts = issue.source === 'pages' && PAGES_WAITING.includes(issue.code) ? [] : [ar ? `${issue.times} ${arabic}` : `${issue.times} ${issue.times === 1 ? one : many}`];
  if (pages) parts.push(pages);
  if (issue.source !== 'limit' && issue.source !== 'brick' && issue.people) parts.push(ar ? peopleCountAr(issue.people) : people(issue.people));
  if ((issue.source === 'ai' || issue.source === 'check' || issue.source === 'brick') && issue.bricks) parts.push(issue.bricks === 1 ? '1 Brick' : `${issue.bricks} Bricks`);
  return parts.join(' · ');
}

/** What Open an issue posts to the public repository: fixed words and counts, no names, places, models or anything a person wrote. */
export function issueDraft(issue: IssueDetail): { title: string; body: string; mark: string } {
  const words = issueWords({ ...issue, quote: undefined, place: undefined });
  // The same as the issue's key for every source that can open one: codes only, so one cause is one issue
  const mark = `issue: ${issue.key}`;
  const title = `[Issue] ${issue.source === 'limit' ? words.cause.replace(/\.$/, '') : `${words.title}: ${words.cause.replace(/\.$/, '')}`} (${issue.code})`;
  // A stopped model is one stop, not a count of anything
  const counts = issue.code.startsWith('model_stopped') ? [] : [`${issueCounts(issue)} in the last 30 days.`, ''];
  const body = [words.cause, '', ...counts, `source: ${issue.source}`, `code: ${issue.code}`, mark].join('\n');
  return { title, body, mark };
}

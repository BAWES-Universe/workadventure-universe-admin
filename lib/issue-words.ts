/**
 * The words of the Issues page: each issue's title and cause in plain words, made from its fixed code and counts. Used by the screens and,
 * in English only, by the draft a GitHub issue is opened with.
 */
import type { Issue, IssueDetail } from './issue-types';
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
  player: ['report', 'reports', 'بلاغ'],
  brick: ['report', 'reports', 'بلاغ'],
};

/** "5 jobs · 3 people", without the time. A limit's title already says how many people, and a Brick report never counts them. */
export function issueCounts(issue: Pick<Issue, 'source' | 'times' | 'people' | 'bricks'>, ar = false): string {
  const [one, many, arabic] = UNITS[issue.source];
  const parts = [ar ? `${issue.times} ${arabic}` : `${issue.times} ${issue.times === 1 ? one : many}`];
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
  const body = [words.cause, '', `${issueCounts(issue)} in the last 30 days.`, '', `source: ${issue.source}`, `code: ${issue.code}`, mark].join('\n');
  return { title, body, mark };
}

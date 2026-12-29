import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseSkillMd, readSkill, skillMd } from '@/lib/brick-skills/format';

// PagerDuty's primary then secondary example and 30 minute escalation interval.
// https://docs.pagerduty.com/incident-management/schedules/escalation-policies
export const SLOTS = 2;
export const SLOT = 30 * 60_000;
// One person across all their Bricks, rolling like the Braze weekly frequency cap.
// https://www.braze.com/docs/user_guide/messaging/messaging_fundamentals/frequency_capping
export const WEEK = 7 * 24 * 60 * 60_000;
export const ASK_LIMIT = 3;

const topics = {
  'price-menu': {
    en: 'Price a menu', ar: 'تسعير قائمة الطعام', question: 'كيف تسعّر قائمة الطعام؟',
    matches: /(?=.*\b(?:menu|menus)\b)(?=.*\b(?:price|pricing|prices|cost|costing)\b)|(?=.*(?:قائمة|منيو))(?=.*(?:سعر|سعّر|تسعير|أسعار|تكلفة))/iu,
  },
  'invoice-check': {
    en: 'Check supplier invoices', ar: 'فحص فواتير الموردين', question: 'كيف تفحص فواتير الموردين؟',
    matches: /(?=.*\binvoices?\b)(?=.*\b(?:check|checks|checking|review|verify|audit|match)\b)|(?=.*(?:فاتورة|فواتير))(?=.*(?:فحص|راجع|مراجعة|تحقق|دقق|تدقيق))/iu,
  },
  'shop-sign': {
    en: 'Draw a shop sign', ar: 'رسم لافتة متجر', question: 'كيف ترسم لافتة متجر؟',
    matches: /(?=.*\bsigns?\b)(?=.*\b(?:shop|store|draw|drawing|design)\b)|(?=.*(?:لافتة|لوحة))(?=.*(?:متجر|محل|رسم|تصميم))/iu,
  },
  'event-plan': {
    en: 'Plan an event', ar: 'تخطيط فعالية', question: 'كيف تخطط لفعالية؟',
    matches: /(?=.*\bevents?\b)(?=.*\b(?:plan|planning|organize|schedule)\b)|(?=.*(?:فعالية|حدث))(?=.*(?:خطط|تخطيط|تنظيم|نظم))/iu,
  },
  'stock-check': {
    en: 'Check stock', ar: 'جرد المخزون', question: 'كيف تجرد المخزون؟',
    matches: /(?=.*\b(?:stock|inventory)\b)(?=.*\b(?:check|checking|count|counting|audit)\b)|(?=.*مخزون)(?=.*(?:جرد|تحقق|فحص|عد))/iu,
  },
} as const;

export type Topic = keyof typeof topics | 'custom';
const key = z.enum([...Object.keys(topics) as Topic[], 'custom', 'look-things-up', 'make-a-clear-table']);
export const fromTurn = z.strictObject({
  question: z.string().optional(), forceFallback: z.boolean().optional(),
  origin: z.literal('owner_dm'), botId: z.string().min(1), userUuid: z.string().min(1),
  requestId: z.string().trim().min(1), topic: key, language: z.enum(['en', 'ar']),
});

const id = z.string().uuid();
// The input contract already used by the Skills editor on #1250.
// https://github.com/BAWES-Universe/workadventure-universe-admin/pull/1250
const steps = z.string().max(4000);
export const actionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('inbox') }),
  z.strictObject({ action: z.literal('ask'), id, question: z.string() }),
  z.strictObject({ action: z.literal('without'), id }),
  z.strictObject({ action: z.literal('dismiss'), id }),
  z.strictObject({ action: z.literal('preview'), id, steps: steps.optional() }),
  z.strictObject({ action: z.literal('teach'), id, steps, review: id, acknowledged: z.boolean().optional() }),
  z.strictObject({ action: z.literal('decline'), id }),
  z.strictObject({ action: z.literal('never'), id }),
]);
export type Turn = z.infer<typeof fromTurn>;
export type Action = z.infer<typeof actionSchema>;
export const digest = (...values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

export function topicIn(key: string): key is Topic {
  return key === 'custom' || Object.hasOwn(topics, key);
}

export function fold(s: string) {
  return s.normalize('NFKD').toLowerCase().replace(/[\p{M}ـ]/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

const stop = new Set(fold('a an the how can do you is this that what for of to in with from and on your my our use when asked كيف يمكن أن يتم يتمكن في من إلى على و ب هذا هذه ذلك عن مع ما هي').split(' '));
function terms(s: string) {
  return fold(s).split(' ').filter(t => t && !stop.has(t)).map(t => t.replace(/^ال(?=..)/, ''));
}

// Fold only the leading verb. The rest of the topic must still be present in full.
function verbs(token: string) {
  if (/^ت\p{Script=Arabic}+$/u.test(token)) return [token, token.slice(1)];
  if (/^[a-z]+ing$/.test(token)) return [token, token.slice(0, -3), token.slice(0, -3) + 'e'];
  return [token];
}

function activity(s: string) {
  return s.replace(/^(?:How do you |كيف )/u, '').replace(/[?؟]$/u, '');
}

export function label(topic: Topic, language: 'en' | 'ar', question = '') {
  if (topic !== 'custom') return topics[topic][language];
  const title = activity(question);
  return title ? title[0].toUpperCase() + title.slice(1) : language === 'ar' ? 'مهارة جديدة' : 'A new skill';
}

// The existing 64-character Agent Skills name constraint, including the prefix.
// https://agentskills.io/specification#name-field
export function skillName(topic: Topic, question: string) {
  return topic === 'custom' ? ('lesson-' + digest(fold(activity(question)))).slice(0, 64) : topic;
}

export function askAbout(topic: Topic, language: 'en' | 'ar') {
  if (topic === 'custom') return language === 'ar' ? 'كيف تفعل ذلك؟' : 'How do you do this?';
  return language === 'ar' ? topics[topic].question : 'How do you ' + topics[topic].en.toLowerCase() + '?';
}

/** All content words, including the action and its object, must occur together. A generic fallback conveys no match. */
export function match(topic: Topic, row: { title: string; description: string }, question = '') {
  const title = fold(row.title);
  const [first, ...objects] = terms(activity(question));
  if (first && objects.some(t => t !== first)) {
    const fits = (source: string) => {
      const tokens = terms(source);
      const keys = new Set(tokens);
      const action = new Set(verbs(first));
      return tokens.some(word => verbs(word).some(form => action.has(form))) && objects.every(t => keys.has(t));
    };
    if (title === fold(activity(question))) return 3;
    if (fits(row.title)) return 2;
    if (fits(row.description)) return 1;
  }
  if (topic === 'custom') return 0;
  const { en, ar, matches } = topics[topic];
  // A tailored question can require additional details. Don't weaken it to just the original category.
  if (question && question !== askAbout(topic, 'en') && question !== askAbout(topic, 'ar')) return 0;
  if (title === fold(en) || title === fold(ar)) return 3;
  if (matches.test(title)) return 2;
  return matches.test(row.description) ? 1 : 0;
}

// Only the owner's chat-saved lesson. The sender's front matter and heading are never part of the copy.
export function original(skill: {
  status: string; source: string; on: boolean; origin: string | null;
  files: unknown; programs: number; title: string;
}): string | null {
  if (skill.status !== 'added' || !skill.on || skill.source !== 'taught' || skill.origin !== null || skill.programs !== 0) return null;
  if (!Array.isArray(skill.files) || skill.files.length !== 1) return null;
  const [file] = skill.files;
  if (file?.path !== 'SKILL.md' || typeof file.text !== 'string') return null;
  const md = parseSkillMd(file.text);
  if (!md.ok) return null;
  const head = `# ${skill.title}\n\n`;
  const body = md.value.body.trim();
  return body.startsWith(head) ? body.slice(head.length) || null : null;
}

// Common instructions avoid needless cautions. A teacher can keep other words after reviewing them.
// This vocabulary never authorizes a number, contact, address or link.
const words = new Set(`
  a an the with to from for of by on in per at up it its or each all any do not that
  and if before after then only this what how much more less no too over under than is are into as
  add sum total cost costs make item items menu ingredient ingredients amount amounts include
  labor labour time profit margin overhead tax taxes fee fees price prices round people remember can
  compare three places nearby list sell below above check verify review match count quantity quantities
  order orders invoice invoices supplier date dates due discounts unit units correct mark flag missing
  duplicates duplicate differences different line lines first last use large small letters contrast colors
  colours color colour readable read easy keep simple text short sign shop space clear choose write
  sketch draw title name place center centre align event plan tasks budget venue schedule start end
  finish allow breaks stock inventory record actual expected difference shelf remaining sort groups
  group category numbers estimate multiply divide calculate against twice repeat final confirm every
  اجمع تكلفة إعداد كل صنف احسب سعر السعر الأسعار قارن بالطلب الطلب الفاتورة الكمية الكميات المخزون
  راجع تحقق من وضح العناصر الأصناف المجموع المكونات عدد تأكد وقت العمل الربح هامش الضريبة أضف
  بثلاثة أماكن قريبة قرب قرّب إلى يسهل تذكره اذكر التي تباع بأقل التكلفة حدد القائمة الأصناف
  استخدم حروفًا حروفا كبيرة ألوان متباينة نصا نصًا واضحا واضحًا عنوان اللوحة اكتب ارسم بخط اجعل
  اختر موعدًا موعدا المكان التاريخ الوقت رتب المهام والوقت للفعالية حدد البداية النهاية سجل الكمية
  والكمية الفعلية المتوقعة الفرق المخزون مع وعدد وحدات الوحدة المورد الفواتير ثم قبل بعد في و على
  لا أي أولا أولًا مرة أخرى قسم اضرب راجع كرر فقط
`.trim().split(/\s+/));

const privateField = /(?:\b(?:iban|swift|acct|account|bank|usd|kwd|eur|kd|gbp|aed|riyals?|dirhams?|dollars?|dinars?|euros?|pounds?|postal|postcode|zipcode|address|street|avenue|road|lane|boulevard|apartment|building|blvd|postbox|suite|phone|mobile|tel|e-?mail|https?|ftp|www|mailto)\b|(?:^|\s)(?:الحساب|حساب|بنك|ايبان|الايبان|دينار|دنانير|ريال|درهم|دولار|يورو|هاتف|جوال|موبايل|عنوان|شارع|الشارع|جادة|منزل|مبني|بناية|عمارة|شقة|قطعة|صندوق بريد)(?:\s|$))/iu;
const hardToken = /[\p{N}\p{Sc}\p{Cf}\p{Cc}@:/\\%#]|\p{L}\.\p{L}/u;

export function hardMarks(text: string): string[] {
  if (!text.trim() || text !== text.trim()) return [text];
  const marked = new Set<string>();
  for (const line of text.split('\n')) {
    const normalized = line.normalize('NFKC').replace(/[。．｡]/gu, '.');
    if (privateField.test(fold(normalized)) || /\b(?:st|rd|ave|dr|ln|apt|p\.?o\.?\s*box)\b/iu.test(normalized) ||
        /\b(?:at|dot)\s+(?:gmail|outlook|hotmail|com|org|net)\b/iu.test(normalized)) marked.add(line);
    for (const token of line.split(' ')) {
      if (hardToken.test(token.normalize('NFKC').replace(/[。．｡]/gu, '.'))) marked.add(token);
    }
  }
  return [...marked];
}

export function cautions(text: string) {
  const tokens = text.match(/[\p{L}\p{M}]+/gu) ?? [];
  return [...new Set(tokens.filter(token => !words.has(token.toLowerCase())))];
}

/** Constrain the form of a question, never the catalogue of activities. No extra sentence, number or named addressee. */
export function plainQuestion(question: string, language: 'en' | 'ar') {
  // The activity is also the local skill title. Same title limit as #1250.
  // https://github.com/BAWES-Universe/workadventure-universe-admin/pull/1250
  if (activity(question).length > 80 || hardMarks(question).length) return false;
  const shaped = language === 'ar' ? /^كيف [\p{Script=Arabic}\p{M} ]+؟$/u : /^How do you [a-z ]+\?$/;
  if (!shaped.test(question)) return false;
  const content = activity(question);
  if (/\b(?:my|our|their|his|her|me|i|you|named|called|at|in|from|near|for|file|chat|document|password)\b|(?:^|\s)(?:عند|في|من|قرب|لدي|لي|لنا|الملف|محادثة|باسم|اسمه|اسمها)(?:\s|$)/iu.test(content)) return false;
  const [first, ...other] = terms(content);
  return !!first && other.some(t => t !== first);
}

export function repeats(question: string, value: string) {
  const privateValue = fold(value);
  if (!privateValue) return false;
  const haystack = ' ' + fold(question) + ' ';
  const contains = (needle: string) => haystack.includes(' ' + needle + ' ');
  if (contains(privateValue)) return true;
  if (!/^\p{Script=Arabic}/u.test(privateValue)) return false;
  // Conjunctions and prepositions attach to an Arabic name. ل + ال contracts to لل.
  for (const prefix of ['و', 'ف', 'ل', 'ب', 'ك', 'ول', 'وب', 'وك', 'فل', 'فب', 'فك']) {
    if (contains(prefix + privateValue)) return true;
    if (prefix.endsWith('ل') && privateValue.startsWith('ال') && contains(prefix + privateValue.slice(1))) return true;
  }
  return false;
}

export function marks(text: string): string[] {
  return [...hardMarks(text), ...cautions(text)];
}

export function incoming(topic: Topic, text: string, question = '', reviewed = false) {
  if ((reviewed ? hardMarks(text) : marks(text)).length) return null;
  const title = label(topic, /\p{Script=Arabic}/u.test(text) ? 'ar' : 'en', question);
  const md = skillMd(skillName(topic, question), title, '# ' + title + '\n\n' + text);
  const read = readSkill([{ path: 'SKILL.md', bytes: Buffer.from(md, 'utf8') }]);
  if (!read.ok || read.value.programs || read.value.files.length !== 1) return null;
  return read.value;
}

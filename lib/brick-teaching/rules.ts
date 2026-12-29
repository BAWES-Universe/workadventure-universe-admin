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
// Also the most a saved skill may hold to be taught: the checks below slow down sharply on very long text.
export const MAX_STEPS = 4000;
const steps = z.string().max(MAX_STEPS);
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

/**
 * The teacher's own short name for a skill outside the five, as a page may show it. Null reads as "a new skill": the name
 * holds private data or a likely name of a person, company or place.
 */
export function publicName(topic: Topic, title: string) {
  if (topic !== 'custom' || title.length > 80 || hardMarks(title).length) return null;
  return cautions(title).some(word => !/^\p{N}/u.test(word)) ? null : title;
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
  const text = body.startsWith(head) ? body.slice(head.length) : '';
  return text && text.length <= MAX_STEPS ? text : null;
}

// Only real private data is refused: phone, bank, card and account numbers, money amounts, links, emails, street
// addresses, and a password or a door, room or access code written out. Hidden characters are refused too, so nothing travels out of sight. Every other step can be taught.
const amount = String.raw`(?:\d(?:[\d,.]*\d)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|واحد|اثنين|ثلاثة|أربعة|خمسة|ستة|سبعة|ثمانية|تسعة|عشرة|عشرين|خمسين|مئة|مائة|مية|ألف|نصف|ربع)`;
// "Two pounds of flour" is a weight, not money.
const currency = String.raw`(?:usd|kwd|kd|k\.d\.?|eur|gbp|aed|sar|qar|bhd|omr|egp|jod|fils|dollars?|dinars?|riyals?|dirhams?|euros?|cents?|pounds?(?!\s+of\b)|دينار(?:ا|اً)?|دنانير|ريال(?:ات)?|درهم|دراهم|دولار(?:ات)?|يورو|فلس|جنيه(?:ات)?|د\.ك)`;
const notMoney = String.raw`(?![\d,.]*\s*(?:%|percent|days?\b|hours?\b|minutes?\b|weeks?\b|months?\b|times\b))`;
const digits = String.raw`\d(?:[ -]?\d){3,}`;
// A secret: the word for it followed by its value. "Choose a strong password" and "enter the code" name no value.
const secret = String.raw`\b(?:password|passcode|pass code|pin (?:code|number)|(?:my|your|our|the|his|her|their) pin|(?:door|room|gate|access|entry|lock|alarm|safe|security|verification|unlock|wi-?fi) (?:code|pin|password))`;
const secretFor = String.raw`(?:\s+(?:for|to|of)\s+(?:the\s+)?\p{L}+(?:\s+\p{L}+)?)??`;
// Words that follow "is" without giving the secret away.
const notSecret = String.raw`(?!(?:a|an|the|not|in|on|at|under|inside|required|needed|wrong|correct|incorrect|right|case|expired|sent|shown|printed|written|changed|different|unique|strong|weak|long|short|valid|invalid|private|secret|hidden|usually|always|never|kept|stored|given|ready|set|same|your|their|what|saved|safe)\b)`;
// A value with no "is" or colon before it has a digit in it: "room code 4821".
const bare = String.raw`(?=[^\s]{3,})[^\s\d]*\d[^\s]*(?!\s*(?:times|digits|characters|letters)\b)`;
const arabicSecret = String.raw`(?<![\p{L}])(?:و|ب|ل)?(?:كلمة\s+(?:ال)?(?:مرور|سر)|(?:ال)?رقم\s+(?:ال)?سري|(?:رمز|كود|رقم)\s+(?:ال)?(?:دخول|مرور|تحقق|باب|غرفة|قفل|سري|أمان))(?![\p{L}])`;
const privateData: RegExp[] = [
  // Links and emails.
  /\b(?:https?|ftp|mailto|tel):\S+/giu,
  /\bwww\.\S+/giu,
  /(?<![\p{L}\p{N}@.-])(?:[\p{L}\p{N}-]+\.)+(?:com|net|org|io|co|me|app|dev|ai|info|biz|shop|store|site|online|xyz|edu|gov|kw|sa|ae|qa|bh|om|eg|jo|lb|uk)(?![\p{L}\p{N}-])(?:\/\S*)?/giu,
  /\b\d{1,3}(?:\.\d{1,3}){3}\b/gu,
  /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+/giu,
  /\b(?:at|dot)\s+(?:gmail|outlook|hotmail|yahoo|icloud)\b|\bdot\s+(?:com|net|org)\b/giu,
  // Phone, bank, card and account numbers that are named as such. Long bare numbers are found below.
  new RegExp(String.raw`(?:\b(?:phone|mobile|whatsapp|telephone|tel)\b|هاتف|تلفون|جوال|موبايل|واتساب)(?:\s+(?:number|no\.?))?\s*(?:is\s+)?[:#-]?\s*\+?${digits}`, 'giu'),
  new RegExp(String.raw`(?:\b(?:call|dial|sms)\b|اتصل(?:\s+(?:على|ب))?)\s*(?:(?:on|at)\s+)?[:#-]?\s*\+?\d(?:[ -]?\d){4,}`, 'giu'),
  new RegExp(String.raw`(?:\b(?:iban|swift|bic|acct|a\/c|account|card|routing|sort code)\b|حساب|بطاقة|ايبان|آيبان)(?:\s*(?:(?:number|num|no|code)\b\.?|رقم|البنكي|المصرفي))*\s*(?:is\s+)?[:=#-]?\s*${digits}`, 'giu'),
  /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,}(?: ?[A-Z0-9]{1,3})?\b/gu,
  /\b(?:SWIFT|swift|BIC)(?:\s+code)?\s*[:=#-]?\s*[A-Z]{6}[A-Z0-9]{2,5}\b/gu,
  // Passwords and codes.
  new RegExp(String.raw`${secret}${secretFor}(?:\s*[:=]\s*\S+|\s+(?:is|was)\s*[:=]?\s*${notSecret}\S+|\s+[#-]?\s*${bare})`, 'giu'),
  new RegExp(String.raw`\bPIN\b${secretFor}(?:\s*[:=]\s*\S+|\s+(?:is|was)\s+${notSecret}\S+|\s+#?\s*\d{3,})`, 'gu'),
  new RegExp(String.raw`${arabicSecret}(?:\s*[:=]\s*\S+|\s+(?:هو|هي)\s*[:=]?\s*(?!(?:مطلوب|خاطئ|صحيح|مختلف|قوي|سري|في|على)(?![\p{L}]))\S+|\s+(?:\S*\d\S*|[A-Za-z][A-Za-z0-9!@#$%^&*._-]{2,}))`, 'gu'),
  // Money.
  /\p{Sc}\s*\d(?:[\d,.]*\d)?|\d(?:[\d,.]*\d)?\s*\p{Sc}/gu,
  new RegExp(String.raw`(?<![\p{L}\p{N}])${amount}[\s-]*(?:و|ب|ل)?(?:ال)?${currency}(?![\p{L}\p{M}])`, 'giu'),
  new RegExp(String.raw`(?<![\p{L}\p{N}])${currency}\s*\d(?:[\d,.]*\d)?`, 'giu'),
  /(?<![\p{L}])(?:دينارين|ريالين|دولارين|درهمين)(?![\p{L}])/gu,
  new RegExp(String.raw`\b(?:price[sd]?|costs?|fee)\b\s*(?:each\s+)?(?:is|are|=|:|at)\s*\d(?:[\d,.]*\d)?${notMoney}`, 'giu'),
  new RegExp(String.raw`\b(?:sell(?:s|ing)?|charge[sd]?)\b\s*(?:(?:it|them|each)\s+)?(?:at|for)\s+\d(?:[\d,.]*\d)?${notMoney}`, 'giu'),
  new RegExp(String.raw`\bpay\s+(?:(?:them|him|her)\s+)?\d(?:[\d,.]*\d)?${notMoney}`, 'giu'),
  /(?:بسعر|السعر(?:\s+هو)?|سعره|سعرها|ثمنه|ثمنها)\s*[:=]?\s*\d(?:[\d,.]*\d)?/gu,
  // Street addresses.
  /(?<![\p{L}\p{N}])(?!(?:The|A|An|Each|This|That|Every|Check|Use|Open|Find|Cross)\s)\p{Lu}[\p{L}'’-]*\s+(?:Street|Avenue|Road|Lane|Boulevard|Blvd|St\.|Ave\.|Rd\.)(?![\p{L}])/gu,
  /\b\d+[a-z]?,?\s+(?:\p{Lu}[\p{L}'’-]*\s+){1,3}(?:[Ss]treet|[Aa]venue|[Rr]oad|[Ll]ane|[Bb]oulevard|Blvd|St\b\.?|Ave\b\.?|Rd\b\.?)(?![\p{L}])/gu,
  /\b\d+[a-z]?,?\s+[\p{L}'’-]+\s+(?:street|avenue|boulevard|blvd)\b/giu,
  /\bstreet\s+(?:(?:no\.?|number|#)\s*)?\d+(?!\s*(?:times|%))/giu,
  /\b(?:avenue|road|house|building|apartment|flat|villa|block|suite|unit|floor)\s+(?:no\.?|number|#)\s*\d+/giu,
  /\b(?:apartment|apt\.?|villa)\s+\d+/giu,
  /\bp\.?\s?o\.?\s?box\b(?:\s*\d+)?/giu,
  /\b(?:zip|postal|post)\s?code\b\s*[:#-]?\s*\d{4,}/giu,
  /(?<![\p{L}])(?:و|ب|ل)?(?:شارع|جادة)\s+(?!رئيسي|تجاري)[\p{L}\p{N}]+/gu,
  /(?:الشارع|الجادة)\s+\d+/gu,
  /(?<![\p{L}])(?:و|ب|ل)?(?:قطعة|منزل|بناية|عمارة|شقة|قسيمة|مبنى)\s+(?:رقم\s+)?\d+/gu,
  /صندوق\s+(?:ال)?بريد(?:\s*\d+)?|(?<![\p{L}])ص\.\s?ب(?![\p{L}])/gu,
];

/** The same text with look-alike digits and dots made plain, character for character, so a match points into the original. */
function plain(line: string) {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    const code = c.charCodeAt(0);
    if (code >= 0x0660 && code <= 0x0669) out += String(code - 0x0660);
    else if (code >= 0x06f0 && code <= 0x06f9) out += String(code - 0x06f0);
    else if (c === '٫' || c === '。' || c === '．' || c === '｡') out += '.';
    else if (c === '٬') out += ',';
    else {
      const normal = c.normalize('NFKC');
      out += normal.length === 1 ? normal : c;
    }
  }
  return out;
}

// A year range or a date is long and is not anybody's number.
const date = /^(?:\d{4}[.-]\d{1,2}[.-]\d{1,2}|\d{1,2}[.-]\d{1,2}[.-]\d{2,4}|(?:19|20)\d\d-(?:19|20)\d\d)$/;

export function hardMarks(text: string): string[] {
  if (!text.trim() || text !== text.trim()) return [text];
  const marked = new Set<string>();
  for (const line of text.split('\n')) {
    const read = plain(line);
    const keep = (start: number, length: number) => marked.add(line.slice(start, start + length).trim());
    for (const pattern of privateData) {
      for (const found of read.matchAll(pattern)) keep(found.index, found[0].length);
    }
    // Phone, card and account numbers: seven digits or more, or an international prefix.
    for (const found of read.matchAll(/\+?\(?\d+(?:(?:[ .-]|\) ?| \()\d+)*/gu)) {
      const count = found[0].replace(/\D/g, '').length;
      if (found[0].startsWith('+') ? count >= 6 : count >= 7 && !date.test(found[0])) keep(found.index, found[0].length);
    }
    for (const token of line.split(' ')) {
      if (/[^\P{C}\t\r]/u.test(token)) marked.add(token);
    }
  }
  const all = [...marked];
  return all.filter(one => !all.some(other => other !== one && other.includes(one)));
}


// A soft mark asks the teacher to look before teaching. It is only for likely names of people, companies and places, and for
// numbers that were not refused.
const set = (list: string) => new Set(list.trim().split(/\s+/));
/** Words that often open a step. A capital there says nothing about a name. */
const openers = set(`
  add adjust agree allow apply arrange ask assign attach avoid back bake balance be begin bend blend boil book brush build buy
  calculate call cancel change charge check choose circle clean clear click close collect colour color combine compare complete
  confirm connect consider contact continue cook cool copy correct count cover crease create cut date decide deliver describe
  design discard divide do double download draft drag draw drop dry edit email enter estimate explain export fill filter find
  finish fit fix flag flatten fold follow format gather get give glue go group hang heat help highlight hold import include
  insert inspect install invite join keep knead label lay leave let lift line link list load lock log look lower make mark match
  measure meet merge message mix move multiply name note number offer open order organise organize pack paint paste pay pick
  pin place plan plant plate point polish post pour prepare press preview price print pull push put raise rate reach read
  record reduce refill remind remove rename repeat replace reply report request reserve reset resize return review rinse roll
  rotate round run save say scan schedule score scroll search season seal select sell send separate serve set sew shake shape
  share shift sign sit sketch slice smooth sort speak spread stack staple start stick stir stop store subtract sum suggest
  switch tag take talk tap tape taste tear tell test thank tick tie tighten tilt title total trace track transfer translate
  trim try tuck turn type undo unfold unpack update upload use verify view visit wait walk warm wash watch wear weigh welcome
  wipe work wrap write
  again also always carefully finally first gently here last lastly later make never next now once only otherwise please second
  slowly sometimes soon still then there third today tomorrow twice
  after although and as at because before both but by during each either every for from how if in into keep like of on or out
  over per since so than that the their them these they this those though through to under unless until up we what when where
  whether which while who why with within without you your a an all any another anything everything it its more most much no
  nothing not one two three four five six seven eight nine ten half some such other others same
  new old small large big blank good best main final extra remaining total every customers suppliers prices items costs steps
`);
/** A capitalised first word followed by one of these is read as an instruction: "Fold the paper". */
const followers = set(`
  the a an this that these those it them your our their his her its each every all any some both up down out in on off over
  back away again together well first then with without to for from by at of into onto as so if when and or not more less
`);
const ordinary = set(`
  i monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october
  november december ramadan eid english arabic french pdf csv vat ok okay sku qr id url faq usb pos kpi am pm a tv pc
`);
const titles = set(fold('السيد السيدة سيد الأستاذ الأستاذة أستاذ الدكتور الدكتورة دكتور المهندس المهندسة شركة مؤسسة مطعم مقهى كافيه مدينة منطقة أبو بن'));
const callers = set(fold('اسأل اسألي كلم كلمي راسل راسلي اتصل اتصلي أخبر أخبري'));
const notNames = set(fold('على من عن إذا ماذا كم هل ما أن إلى في مع هو هي هم عند قبل بعد ثم أو أولا مرة لا'));
const arabic = /\p{Script=Arabic}/u;

export function cautions(text: string) {
  const found = new Set<string>();
  const letters = (script: RegExp) => [...text].filter(c => script.test(c)).length;
  const [ar, latin] = [letters(/(?=\p{L})\p{Script=Arabic}/u), letters(/\p{Script=Latin}/u)];
  const lower = new Set(text.match(/(?<![\p{L}\p{M}])\p{Ll}[\p{L}\p{M}]*/gu) ?? []);
  for (const line of text.split('\n')) {
    // The number that lists a step is not part of it.
    const marker = /^\s*\p{N}+[.)]\s+/u.exec(line)?.[0].length ?? 0;
    const tokens = [...line.matchAll(/\p{N}+(?:[.,٫٬:\/-]\p{N}+)*%?|[\p{L}\p{M}]+(?:['’][\p{L}\p{M}]+)*/gu)].filter(t => t.index >= marker);
    tokens.forEach((token, i) => {
      const word = token[0];
      if (/^\p{N}/u.test(word)) { found.add(word); return; }
      const key = word.toLowerCase().replace(/['’]s$/, '');
      if (ordinary.has(key)) return;
      // A word in the other alphabet is most often a name.
      if (arabic.test(word) ? ar < latin : latin < ar) { found.add(word); return; }
      if (arabic.test(word)) {
        const before = i ? fold(tokens[i - 1][0]) : '';
        const name = fold(word);
        if (titles.has(before) && !notNames.has(name)) found.add(word);
        const called = name.replace(/^ب(?=..)/, '');
        if (callers.has(before) && !notNames.has(name) && !called.startsWith('ال')) found.add(word);
        return;
      }
      if (!/^\p{Lu}/u.test(word)) return;
      const before = line.slice(marker, token.index).replace(/[\s"“‘'([]+$/u, '');
      const opening = !before || (/[.!?:;•*–—-]$/u.test(before) && !/\b(?:Mr|Mrs|Ms|Dr|Prof)\.$/u.test(before));
      if (opening) {
        const next = tokens[i + 1];
        const touching = next && /^\s+$/u.test(line.slice(token.index + word.length, next.index));
        if (openers.has(key) || followers.has(key) || lower.has(key)) return;
        if (touching && (followers.has(next[0].toLowerCase()) || /^\p{N}/u.test(next[0]))) return;
      }
      found.add(word);
    });
  }
  return [...found];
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

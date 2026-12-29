/**
 * Whether words touch someone's address, money or health. A friend's Brick never drafts an answer about these.
 * The check leans towards private: a wrong yes only means the person is asked without a draft.
 */
export type PrivateTopic = 'address' | 'money' | 'health';

// An Arabic word may carry "and", "with", "for" or "the" in front, and a pronoun or ending behind.
const ar = (words: string) => new RegExp(String.raw`(?<![\p{L}])(?:و|ف|ب|ل|ك)?(?:ال|لل)?(?:${words})(?:ي|ك|كم|ه|ها|هم|نا|ة|ات|ك?ن)?(?![\p{L}])`, 'u');

const topics: [PrivateTopic, RegExp[]][] = [
  ['address', [
    /\b(?:address(?:es)?|where\s+(?:\S+\s+){0,3}(?:live|lives|living|stay|stays|staying)\b|apartment|flat|villa|block\s+\d+|street|house\s+number|building\s+number|post\s?code|zip\s?code|home\s+location|location\s+pin)\b/iu,
    ar('عنوان|عناوين|تسكن|تسكنين|يسكن|تسكنون|ساكن|ساكنة|شارع|شقة|قطعة|لوكيشن|موقعك|موقع البيت'),
  ]],
  ['money', [
    /\b(?:money|salary|salaries|wages?|income|pay(?:s|ing|check|ment|ments)?|paid|owes?|owed|loans?|debts?|bank(?:ing)?|iban|account|credit\s+card|cash|price|cost|rent|budget|afford|invoice|refund|dollars?|dinars?|kwd|usd|eur|gbp)\b|\p{Sc}|\bKD\b/iu,
    ar('فلوس|مال|أموال|مبلغ|راتب|معاش|دين|ديون|قرض|بنك|حساب|سعر|إيجار|دينار|دنانير|دولار|ريال|ميزانية|تحويل|فاتورة'),
  ]],
  ['health', [
    /\b(?:health|healthy|sick|ill|illness|unwell|doctor|hospital|clinic|medical|medicine|medication|pills?|pregnan\w*|diagnos\w*|therapy|therapist|surgery|symptoms?|disease|cancer|diabet\w*|mental|depress\w*|anxi\w*|injur\w*|pain|fever|period\s+pains?)\b/iu,
    ar('صحة|صحتك|صحي|مريض|مريضة|مرض|تعبان|تعبانة|طبيب|دكتور|دكتورة|مستشفى|عيادة|دواء|أدوية|حامل|حمل|علاج|عملية|اكتئاب|ألم|وجع|سكري|حرارة|سخونة'),
  ]],
];

export function privateTopic(text: string): PrivateTopic | null {
  const plain = text.normalize('NFKC').replace(/[\p{M}ـ]/gu, '');
  return topics.find(([, patterns]) => patterns.some(pattern => pattern.test(plain)))?.[0] ?? null;
}

/** A question that names a time, a day or being free. Free times only go by themselves for one of these. */
export function mentionsTime(text: string): boolean {
  return /\b(?:free|available|availability|busy|when|time|today|tonight|tomorrow|week|weekend|morning|afternoon|evening|night|breakfast|lunch|dinner|coffee|meet|mon|tues?|wed|thur?s?|fri|sat|sun|(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|march|april|may|june|july|august|september|october|november|december)\b|متى|فاضي|فاضية|متفرغ|متاح|مشغول|وقت|اليوم|غدا|بكرة|باجر|الليلة|الأسبوع|الإجازة|عشاء|غداء|فطور|مساء|صباح|الأحد|الاثنين|الإثنين|الثلاثاء|الأربعاء|الخميس|الجمعة|السبت/iu.test(text);
}

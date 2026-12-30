/**
 * Whether words touch someone's address, money or health. A friend's Brick never drafts an answer about these.
 * The check errs towards private, but a wrong yes is not free: a private card gives no way to answer. So a word
 * with an everyday meaning counts only where it means the private thing. The bot server holds the same lists,
 * and both are tested with the same sentences (__tests__/fixtures/private-sentences.json).
 */
export type PrivateTopic = 'address' | 'money' | 'health';

// An Arabic word may carry "and", "with", "for" or "the" in front, and a pronoun or ending behind.
const arabic = (words: string) =>
  new RegExp(String.raw`(?<![\p{L}])(?:و|ف|ب|ل|ك)?(?:ال|لل)?(?:${words})(?:ي|ك|كم|ه|ها|هم|نا|ة|ات|ك?ن)?(?![\p{L}])`, 'u');
/** Words that would mean something else with an ending, such as "المال" (money) and "المالك" (the owner). */
const whole = (words: string) => new RegExp(String.raw`(?<![\p{L}])(?:و|ف|ب|ل)?(?:${words})(?![\p{L}])`, 'u');

// A word with an everyday meaning ("street food", "pay attention", "flat pack") counts only where it means the private thing.
const topics: [PrivateTopic, RegExp[]][] = [
  [
    'address',
    [
      /\b(?:address(?:es)?|where\s+(?:\S+\s+){0,3}(?:live|lives|living|stay|stays|staying)\b|apartment|villa|block\s+\d+|house\s+number|building\s+number|post\s?code|zip\s?code|home\s+location|location\s+pin)\b/iu,
      /\bwhere(?:'s|’s|\s+is|\s+are)\s+(?:your|his|her|their)\s+(?:house|home|place)\b/iu,
      /\b(?:(?:your|his|her|their|my|our)\s+(?:flat|street)\b|(?:what|which)\s+street\b|(?:on|at)\s+[\p{L}'’-]+\s+street\b)(?!\s+(?:pack|white|tyre|tire|screen|shoes?|food|art|market|wear|view|party))/iu,
      /\b(?:street\s+(?:name|number)|flat\s+(?:number\b|no\.?\s*\d)|\d+\s+[\p{L}'’-]+\s+street\b)/iu,
      arabic(
        'عنوان(?!\\s+(?:ال)?(?:كتاب|فيلم|أغنية|اغنية|مقال|رواية|مسلسل|درس|بحث|حلقة|موضوع|لعبة))|عناوين|تسكن|تسكنين|يسكن|تسكنون|ساكن|ساكنة|أي شارع|اسم الشارع|رقم الشارع|شارع رقم|شارعك|شارعكم|شقة|شقتك|شقتكم|رقم القطعة|قطعة رقم|أي قطعة(?!\\s+(?:غيار|كيك|حلوى))|قطعتك|قطعتكم|لوكيشن|موقعك|موقعكم|موقع البيت|وين بيتك|وين بيتكم|أين بيتك|بيتك وين|وين منزلك|أين منزلك'
      ),
    ],
  ],
  [
    'money',
    [
      /\b(?:money|salary|salaries|wages?|income|paycheck|payments?|loans?|debts?|bank(?:ing)?|iban|credit\s+card|cash|price|cost|rent|budget|afford|invoice|refund|dollars?|dinars?|kwd|usd|eur|gbp)\b|\p{Sc}|\bKD\b/iu,
      /\b(?:pay(?:s|ing)?|paid|owes?|owed)\b(?!\s+(?:attention|a\s+visit|respects?|a\s+compliment|tribute|heed|a\s+call))/iu,
      /\b(?:account\s+(?:number|balance|details)|(?:savings|paypal)\s+account)\b/iu,
      arabic(
        'فلوس|فلوسك|مبلغ|راتب|معاش|ديون|مديون|مديونة|عليك دين|عليه دين|عليها دين|قرض|بنك|رقم الحساب|رقم حساب|سعر|إيجار|دينار|دنانير|دولار|كم ريال|ريالات|ميزانية|تحويل|فاتورة'
      ),
      whole('المال|للمال|أموال|الأموال|أموالك'),
    ],
  ],
  [
    'health',
    [
      /\b(?:health|healthy|sick|ill|illness|unwell|doctor|hospital|clinic|medical|medicine|medication|pills?|pregnan\w*|diagnos\w*|therapy|therapist|surgery|symptoms?|disease|cancer|diabet\w*|mental|depress\w*|anxi\w*|injur\w*|pain|fever|period\s+pains?)\b/iu,
      arabic(
        'صحة|صحتك|صحي|مريض|مريضة|مرض|تعبان|تعبانة|طبيب|دكتور|دكتورة|مستشفى|عيادة|دواء|أدوية|حامل|فترة الحمل|علاج|عملية جراحية|العملية الجراحية|عمليتك|سويت عملية|سوى عملية|سوت عملية|عملت عملية|أجريت عملية|اكتئاب|وجع|سخونة|مرض السكر|عندك سكر|عنده سكر|عندها سكر|عندك سكري|عنده سكري|عندها سكري|حرارتك|حرارتي|حرارته|حرارتها|عندك حرارة|عنده حرارة|عندها حرارة|فيك حرارة'
      ),
      whole('(?<!برج )الحمل|حملك|الألم|ألمك|آلام|ألم في|ألم بال|السكري'),
    ],
  ],
];

export function privateTopic(text: string): PrivateTopic | null {
  const plain = text.normalize('NFKC').replace(/[\p{M}ـ]/gu, '');
  return topics.find(([, patterns]) => patterns.some(pattern => pattern.test(plain)))?.[0] ?? null;
}

/** A question that names a time, a day or being free. Free times only go by themselves for one of these. */
export function mentionsTime(text: string): boolean {
  return /\b(?:free|available|availability|busy|when|time|today|tonight|tomorrow|week|weekend|morning|afternoon|evening|night|breakfast|lunch|dinner|coffee|meet|mon|tues?|wed|thur?s?|fri|sat|sun|(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|march|april|may|june|july|august|september|october|november|december)\b|متى|فاضي|فاضية|متفرغ|متاح|مشغول|وقت|اليوم|غدا|بكرة|باجر|الليلة|الأسبوع|الإجازة|عشاء|غداء|فطور|مساء|صباح|الأحد|الاثنين|الإثنين|الثلاثاء|الأربعاء|الخميس|الجمعة|السبت/iu.test(text);
}

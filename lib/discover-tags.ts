/**
 * The tags a creation on Discover can carry. A fixed list (no free text): the check picks them with the categories, and the maker can
 * change them. A slug never changes once shipped, because items keep it. Grouped so the check can ask about each group on its own and
 * the game can list them under headings.
 */

export const MAX_TAGS = 5;

interface TagGroup {
  slug: string;
  label: { en: string; ar: string };
  /** What the check is asked about this group. */
  question: string;
  /** slug, English, Arabic */
  tags: ReadonlyArray<readonly [string, string, string]>;
}

export const TAG_GROUPS: readonly TagGroup[] = [
  {
    slug: 'play',
    label: { en: 'Play', ar: 'اللعب' },
    question: 'If this is a game, what kind of game is it?',
    tags: [
      ['action', 'Action', 'حركة'],
      ['adventure', 'Adventure', 'مغامرة'],
      ['arcade', 'Arcade', 'أركيد'],
      ['board', 'Board', 'ألعاب الطاولة'],
      ['card', 'Card', 'ورق'],
      ['casual', 'Casual', 'خفيفة'],
      ['puzzle', 'Puzzle', 'ألغاز'],
      ['racing', 'Racing', 'سباق'],
      ['role-playing', 'Role playing', 'تقمّص أدوار'],
      ['simulation', 'Simulation', 'محاكاة'],
      ['sports', 'Sports', 'رياضة'],
      ['strategy', 'Strategy', 'استراتيجية'],
      ['trivia', 'Trivia', 'معلومات عامة'],
      ['word', 'Word', 'كلمات'],
    ],
  },
  {
    slug: 'who-and-how',
    label: { en: 'Who and how', ar: 'لمن وكيف' },
    question: 'Who is it made for, or how is it played or used?',
    tags: [
      ['kids', 'Kids', 'للأطفال'],
      ['family', 'Family', 'للعائلة'],
      ['teams', 'Teams', 'للفرق'],
      ['two-players', 'Two players', 'لاعبان'],
      ['many-players', 'Many players', 'عدة لاعبين'],
      ['3d', '3D', 'ثلاثي الأبعاد'],
    ],
  },
  {
    slug: 'learning',
    label: { en: 'Learning', ar: 'التعلّم' },
    question: 'Which subject does it teach or practise? Being written in a language is not teaching it.',
    tags: [
      ['languages', 'Languages', 'لغات'],
      ['arabic', 'Arabic', 'العربية'],
      ['english', 'English', 'الإنجليزية'],
      ['math', 'Math', 'رياضيات'],
      ['history', 'History', 'تاريخ'],
      ['geography', 'Geography', 'جغرافيا'],
      ['coding', 'Coding', 'برمجة'],
      ['religion', 'Religion', 'دين'],
    ],
  },
  {
    slug: 'doing',
    label: { en: 'Doing', ar: 'الأدوات' },
    question: 'What working tool does it give the person who opens it?',
    tags: [
      ['planner', 'Planner', 'مخطط'],
      ['checklist', 'Checklist', 'قائمة مهام'],
      ['tracker', 'Tracker', 'متابعة'],
      ['calculator', 'Calculator', 'حاسبة'],
      ['timer', 'Timer', 'مؤقت'],
      ['generator', 'Generator', 'مولّد'],
      ['chart', 'Chart', 'رسم بياني'],
      ['map', 'Map', 'خريطة'],
      ['form', 'Form', 'نموذج'],
    ],
  },
  {
    slug: 'making',
    label: { en: 'Making', ar: 'الإبداع' },
    question: 'What does the person make or enjoy making with it, or what creative work is it?',
    tags: [
      ['drawing', 'Drawing', 'رسم'],
      ['colouring', 'Colouring', 'تلوين'],
      ['piano-and-instruments', 'Piano and instruments', 'آلات موسيقية'],
      ['story', 'Story', 'قصة'],
      ['poetry', 'Poetry', 'شعر'],
    ],
  },
  {
    slug: 'life',
    label: { en: 'Life', ar: 'الحياة' },
    question: 'Which everyday occasion or need is it for?',
    tags: [
      ['recipes', 'Recipes', 'وصفات'],
      ['shopping', 'Shopping', 'تسوق'],
      ['invitation', 'Invitation', 'دعوة'],
      ['greeting', 'Greeting', 'تهنئة'],
      ['wedding', 'Wedding', 'زفاف'],
      ['portfolio', 'Portfolio', 'معرض أعمال'],
      ['resume', 'Resume', 'سيرة ذاتية'],
      ['menu', 'Menu', 'قائمة طعام'],
      ['quiz', 'Quiz', 'اختبار'],
    ],
  },
];

export const TAG_SLUGS: readonly string[] = TAG_GROUPS.flatMap((group) => group.tags.map(([slug]) => slug));
const KNOWN = new Set(TAG_SLUGS);

export const isTag = (slug: string): boolean => KNOWN.has(slug);

/** Each tag's English and Arabic names by its slug, as JSON: search reads both, as it does for categories. */
export const TAG_WORDS: string = JSON.stringify(Object.fromEntries(TAG_GROUPS.flatMap((group) => group.tags.map(([slug, en, ar]) => [slug, `${en} ${ar}`]))));

/** Known tags only, each once, at most five, in the order given. */
export const cleanTags = (tags: readonly string[]): string[] => [...new Set(tags.filter(isTag))].slice(0, MAX_TAGS);

/** The list the game draws the picker and the chips from. */
export const tagCatalogue = () => ({
  groups: TAG_GROUPS.map(({ slug, label }) => ({ slug, label })),
  tags: TAG_GROUPS.flatMap((group) => group.tags.map(([slug, en, ar]) => ({ slug, group: group.slug, label: { en, ar } }))),
});

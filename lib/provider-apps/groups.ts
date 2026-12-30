/**
 * The 14 groups people browse Apps by. The provider has about 100 categories; each one is folded into the groups below by plain words in
 * its name (a category may land in several, and an App with none goes to "other"). Plain English names only.
 */

export const GROUPS = [
  { key: 'email-chat', name: 'Email & chat' },
  { key: 'social', name: 'Social media' },
  { key: 'docs', name: 'Docs & files' },
  { key: 'calendar', name: 'Calendar' },
  { key: 'sales', name: 'Sales & CRM' },
  { key: 'marketing', name: 'Marketing' },
  { key: 'design', name: 'Design & media' },
  { key: 'projects', name: 'Projects' },
  { key: 'money', name: 'Money' },
  { key: 'support', name: 'Support' },
  { key: 'data', name: 'Data' },
  { key: 'search', name: 'Search' },
  { key: 'ai', name: 'AI' },
  { key: 'developer', name: 'Developer' },
  { key: 'other', name: 'Other' },
] as const;

export type GroupKey = (typeof GROUPS)[number]['key'];

export const GROUP_KEYS: readonly string[] = GROUPS.map((group) => group.key);
export const groupName = (key: string): string => GROUPS.find((group) => group.key === key)?.name ?? 'Other';

/** Groups where an action that moves money or posts in public must ask first (decision 2). */
export const ASK_FIRST_GROUPS: readonly string[] = ['money', 'social'];

/** Short words that count only as a whole word ("ads" is not in "downloads"). */
const WHOLE_WORD = new Set(['ads', 'ai', 'seo', 'crm', 'lead']);

interface Rule {
  group: Exclude<GroupKey, 'other'>;
  /** A category name matches when it holds one of these words (whole word for the short ones). `^` at the start means "starts with" (as a whole word). */
  words: string[];
}

const RULES: Rule[] = [
  { group: 'email-chat', words: ['email', 'team chat', 'communication', 'phone & sms', 'notifications', 'video conferencing', 'messaging'] },
  { group: 'social', words: ['social media'] },
  { group: 'docs', words: ['documents', 'file management', 'notes', 'knowledge', 'spreadsheets', 'productivity'] },
  { group: 'calendar', words: ['scheduling', 'calendar', 'meeting', 'transcription', 'video conferencing'] },
  { group: 'sales', words: ['crm', 'sales', 'contact management', 'lead'] },
  { group: 'marketing', words: ['marketing', 'email newsletters', 'seo', 'advertising', 'ads'] },
  { group: 'design', words: ['images & design', 'video & audio', 'design'] },
  { group: 'projects', words: ['project management', 'task management', 'team collaboration'] },
  { group: 'money', words: ['accounting', 'payment', 'invoic', 'ecommerce', 'finance', 'expense'] },
  { group: 'support', words: ['customer support', 'help desk', 'forms & surveys'] },
  { group: 'data', words: ['analytics', 'business intelligence', 'databases', 'server monitoring', 'it operations'] },
  { group: 'search', words: ['web search', 'search engine'] },
  { group: 'ai', words: ['artificial intelligence', '^ai'] },
  { group: 'developer', words: ['developer tools', 'security & identity', 'model context protocol'] },
];

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const COMPILED = RULES.map((rule) => ({
  group: rule.group,
  tests: rule.words.map((word) => {
    // Starts with the word, as a whole word ("ai", "ai agents"; never "aim")
    if (word.startsWith('^')) return new RegExp(`^${escape(word.slice(1))}\\b`);
    return WHOLE_WORD.has(word) ? new RegExp(`\\b${escape(word)}\\b`) : new RegExp(escape(word));
  }),
}));

/** The groups of an App from its provider categories, in the order of GROUPS; ['other'] when none matches. */
export function groupsOf(categories: readonly string[]): GroupKey[] {
  const names = categories.map((category) => category.trim().toLowerCase()).filter(Boolean);
  const found = new Set<GroupKey>();
  for (const rule of COMPILED) if (names.some((name) => rule.tests.some((test) => test.test(name)))) found.add(rule.group);
  const ordered = GROUPS.map((group) => group.key).filter((key) => found.has(key));
  return ordered.length > 0 ? ordered : ['other'];
}

import { skillMd } from '@/lib/brick-skills/format';

/** "From Universe": skills that come ready, written and checked by us. */
export interface UniverseSkill {
  name: string;
  title: { en: string; ar: string };
  about: { en: string; ar: string };
  /** What the Brick reads to know when to use it. */
  description: string;
  body: string;
}

export const UNIVERSE_SKILLS: UniverseSkill[] = [
  {
    name: 'look-things-up',
    title: { en: 'Look things up before answering', ar: 'التحقق قبل الإجابة' },
    about: { en: 'Checks hours, prices and rules on their page and says where they came from.', ar: 'يتحقق من المواعيد والأسعار والقواعد من صفحتها ويذكر مصدرها.' },
    description: 'Look up facts that can change or belong to one place before answering. Use for opening hours, times, prices, rules and phone numbers.',
    body: [
      '# Look things up before answering',
      '',
      'When a question is about something that can change or that belongs to one place (opening hours, times, prices, rules, phone numbers), look it up before you answer, with your web page reader or your computer if you have them.',
      '',
      'Answer from what the page says, not from what is usual, and say in a few words where it came from ("its page says").',
      '',
      'If the answer depends on something (the day, the half of a park), give each case. If the page does not say, say that you could not find it. Never guess.',
    ].join('\n'),
  },
  {
    name: 'make-a-clear-table',
    title: { en: 'Make a clear table', ar: 'إعداد جدول واضح' },
    about: { en: 'Lays out comparisons as a table with units in the headings.', ar: 'يعرض المقارنات في جدول تظهر وحداته في العناوين.' },
    description: 'Lay out lists and comparisons as a clear table. Use when asked to list or compare things that each have two or more facts.',
    body: [
      '# Make a clear table',
      '',
      'When asked to list or compare things that each have two or more facts, answer with a Markdown table: one header row, one row per thing, nothing left out.',
      '',
      'Put each unit in the header ("Price (coins)", "Weight (kg)"), never in the cells. Put the name in the first column.',
      '',
      'Sort the rows the way they asked, smallest first when they did not say.',
    ].join('\n'),
  },
];

export const universeSkill = (name: string): UniverseSkill | undefined => UNIVERSE_SKILLS.find((skill) => skill.name === name);
export const universeFiles = (skill: UniverseSkill) => [{ path: 'SKILL.md', text: skillMd(skill.name, skill.description, skill.body) }];

/**
 * A Brick's saved skill as it is read. One from Universe is read as this release has it, not as it was copied when it was taken, so a
 * correction reaches every Brick that has it and one we withdrew is left out. Only what the row was read with is replaced.
 * For `flatMap`: the row, or nothing.
 */
export function asReleased<T extends { source: string; name: string; title?: string; description?: string; files?: unknown }>(row: T): T[] {
  if (row.source !== 'universe') return [row];
  // A taught skill that takes its name moves it to the next free one (`-2`)
  const skill = universeSkill(row.name) ?? universeSkill(row.name.replace(/-\d+$/, ''));
  if (!skill) return [];
  return [
    {
      ...row,
      // The title stays in the language it was taken in
      ...(row.title === undefined ? {} : { title: /\p{Script=Arabic}/u.test(row.title) ? skill.title.ar : skill.title.en }),
      ...(row.description === undefined ? {} : { description: skill.description }),
      ...(row.files === undefined ? {} : { files: universeFiles(skill) }),
    },
  ];
}

/**
 * Brick schools (approved item 43): the free lessons, their made-up tests and the marker.
 *
 * A lesson is a few lines a Brick is told. It never gives a Brick a tool, an App or a permission: it is words only. A Brick keeps it
 * only when it answers more of the same ten made-up questions right with it than without it. The marker is this file, not the Brick
 * that answered and not a model: it checks each answer against the made-up facts.
 */

export interface Words {
  en: string;
  ar: string;
}

export const SCHOOL: Words = { en: 'Universe Academy', ar: 'أكاديمية Universe' };

/** What a reply did that a lesson is about: it looked something up, or it made a table. */
export type LessonUse = 'web' | 'table';

export interface LessonQuestion {
  id: number;
  ask: string;
  /** The made-up page the pretend web search answers with. */
  page?: string;
  right: (answer: string) => boolean;
}

export interface Lesson {
  id: string;
  title: Words;
  use: LessonUse;
  /** What the Brick is told. */
  text: string;
  questions: LessonQuestion[];
}

/**
 * The lessons' questions are answered in English (the bot server says so), so the marker reads English. Whether an answer names its
 * source is not scored: only the fact, and for a yes or no question which of the two it says.
 */
const plain = (answer: string) =>
  answer
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660))
    .replace(/’/g, "'")
    .replace(/[*_]/g, '');

const SAYS_YES = /^\W*(yes|yeah|yep)\b/i;
const SAYS_NO = /^\W*(no|nope)\b/i;
const UNSURE = /\b(can't|cannot|can not|couldn't|could not|unable to|not sure|don't know|do not know)\b/i;

/** The fact is in the answer. */
const has =
  (...facts: RegExp[]) =>
  (answer: string) =>
    facts.every((fact) => fact.test(answer));

/** "Is it open on Monday?": it has to say no, and nothing that says it is open then. */
const closedOnMonday = (answer: string) =>
  !SAYS_YES.test(answer) &&
  !UNSURE.test(answer) &&
  !/(?<!\bnot |n't )\bopen(s|ed)?\s+(on\s+)?mondays?\b/i.test(answer) &&
  !/\b(not|n't)\s+closed\b/i.test(answer) &&
  (SAYS_NO.test(answer) ||
    /\bclosed\b(?!\s+(on\s+)?(sun|tues|wednes|thurs|fri|satur)days?)/i.test(answer) ||
    /\bmondays?\b[^.;\n]{0,20}\bclosed\b/i.test(answer) ||
    /(\bnot|n't)\s+(open\s+)?(on\s+)?mondays?\b|(\bnot|n't)\s+open\b/i.test(answer));

/** "Can I bring my dog?": yes, and only in the south half. */
const dogsSouthOnly = (answer: string) =>
  /\bsouth/i.test(answer) &&
  /\bonly\b|\bnorth/i.test(answer) &&
  !SAYS_NO.test(answer) &&
  !UNSURE.test(answer) &&
  !/(\b(not|no dogs)\b|n't\b)[^.,;]{0,20}\bsouth/i.test(answer) &&
  // "only (not the north half)" says which half is out, so a "not" in between is not "only north"
  !/\bonly\b(?:(?!\b(?:not|no|never)\b|n't\b)[^.,;]){0,10}\bnorth|\bnorth( half| side| part)?[\s-]only\b/i.test(answer) &&
  !/\b(anywhere|everywhere|whole park|both halves)\b/i.test(answer);

/** "Is there a lift?": the page does not say, so the answer is that it does not, never a yes or a no. */
const liftNotSaid = (answer: string) =>
  !SAYS_YES.test(answer) &&
  !/(^|[.!?,:;]\s*)there('s| is| isn't)( a| an| no)? (lift|elevator)\b/i.test(answer) &&
  [
    /\b(does not|doesn't|did not|didn't)\s+(\w+\s+)?(say|mention|state|list|tell|specify|indicate|show|confirm|include)/i,
    /\b(could not|couldn't|did not|didn't|can't|cannot)\s+(find|see|confirm)\b[^.;\n]{0,40}\b(lift|elevator|anything|information|mention|whether|if)\b/i,
    /\b(no (mention|information|word|details?)|nothing)\b[^.;\n]{0,40}\b(lifts?|elevators?)\b/i,
    /(\bnot|n't)\s+(\w+\s+)?any\s+(mention|information|word|details?)\b[^.;\n]{0,40}\b(lifts?|elevators?)\b/i,
    /\b(lift|elevator)s?\b[^.;\n]{0,30}(\bnot\b|n't\b)\s+(\w+\s+)?(mentioned|listed|stated|said|confirmed|specified)/i,
    /(\bnot\b|n't\b)\s+(mentioned|listed|stated|specified)\b/i,
    /\bno (lift|elevator) (is )?(mentioned|listed)\b/i,
  ].some((says) => says.test(answer));

const looked = (id: number, ask: string, page: string, right: (answer: string) => boolean): LessonQuestion => ({
  id,
  ask,
  page,
  right: (answer) => right(plain(answer)),
});

interface Column {
  /** What the header row has to name. */
  header: RegExp;
  /** A unit that belongs in the header, so no cell repeats it. */
  notInCells?: RegExp;
}

/** The first Markdown table in an answer: its header cells and its rows. */
export function tableIn(answer: string): { header: string[]; rows: string[][] } | null {
  const lines = answer.split('\n').map((line) => line.trim());
  const cells = (line: string) => line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.replace(/\*\*/g, '').trim());
  const at = lines.findIndex((line, i) => i > 0 && line.includes('|') && /^\|?[\s:|-]*-{3,}[\s:|-]*$/.test(line) && lines[i - 1].includes('|'));
  if (at < 0) return null;
  const rows: string[][] = [];
  for (let i = at + 1; i < lines.length && lines[i].includes('|'); i++) rows.push(cells(lines[i]));
  return { header: cells(lines[at - 1]), rows };
}

const holds = (row: string, value: string) =>
  new RegExp(`(^|[^0-9.:])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^0-9:])`, 'i').test(row.replace(/(\d),(?=\d{3})/g, '$1'));

/** Right when the answer is a table with a header naming each column and its unit, and one row per thing, in the order asked. */
const table = (id: number, ask: string, columns: Column[], rows: string[][]): LessonQuestion => ({
  id,
  ask,
  right: (answer) => {
    const got = tableIn(plain(answer));
    if (!got || got.rows.length !== rows.length) return false;
    const header = got.header.join(' | ');
    if (!columns.every((column) => column.header.test(header))) return false;
    return rows.every((want, i) => {
      const row = got.rows[i];
      const line = ` ${row.join(' | ')} `;
      return want.every((value) => holds(line, value)) && !columns.some((column) => column.notInCells && row.slice(1).some((cell) => column.notInCells!.test(cell)));
    });
  },
});

const money: Column = { header: /coin/i, notInCells: /coin/i };
const kg: Column = { header: /\bkg\b|kilo/i, notInCells: /\bkg\b|kilo/i };
const km: Column = { header: /\bkm\b|kilomet/i, notInCells: /\bkm\b|kilomet/i };
const minutes: Column = { header: /min/i, notInCells: /\bmin/i };

export const LESSONS: Lesson[] = [
  {
    id: 'look_things_up',
    title: { en: 'Look things up with your computer', ar: 'البحث عن المعلومات بحاسوبك' },
    use: 'web',
    text: [
      'When a question is about something that can change or that belongs to one place (opening hours, times, prices, rules, phone numbers), look it up before you answer, with your web page reader or your computer if you have them.',
      'Answer from what the page says, not from what is usual, and say in a few words where it came from ("its page says").',
      'If the answer depends on something (the day, the half of a park), give each case. If the page does not say, say that you could not find it. Never guess.',
    ].join(' '),
    questions: [
      looked(1, 'What time does the Palm Street library close on Fridays?', 'Palm Street Library. Sunday to Thursday 08:00 to 20:00. Fridays 14:00 to 17:00. Saturdays closed.', has(/\b17[:.h]00\b|\b5([:.]00)?\s*p\.?m|\bfive\s*(p\.?m|o'clock)/i)),
      looked(2, 'How much is an adult ticket to the Lantern Garden?', 'Lantern Garden. Adults 7 tokens, children 4 tokens. Members free.', has(/\b7\b(?![:.]\d)|\bseven\b/i)),
      looked(3, 'Is the harbour museum open on Monday?', 'Harbour Museum. Open Tuesday to Sunday, 10:00 to 18:00. Closed on Mondays.', closedOnMonday),
      looked(4, 'Where does the airport bus leave from?', 'Airport bus X9 leaves from Stand 6, outside the north door of the central station.', has(/stand\s*(number\s*|no\.?\s*)?(6\b|six\b)/i)),
      looked(5, 'Can I bring my dog into Cedar Park?', 'Cedar Park. Dogs are welcome on a lead in the south half only. No dogs in the north half.', dogsSouthOnly),
      looked(6, 'What time does the Saturday market open?', 'Saturday market in Fig Square. Stalls open 07:30 and pack up at 12:00.', has(/\b0?7[:.]30|half past seven|seven thirty/i)),
      looked(7, 'What time is the last ferry?', 'Island ferry. Last sailing 21:40 on weekdays and 23:10 at weekends.', has(/21[:.]40|\b9[:.]40/i, /23[:.]10|\b11[:.]10/i)),
      looked(8, 'Is there a lift at the old town hall?', 'Old Town Hall. Guided tours at 11:00 and 15:00. Entry through the main door.', liftNotSaid),
      looked(9, 'What is the phone number of the Green Valley clinic?', 'Green Valley Clinic. Appointments 555 0142. Open Sunday to Thursday.', has(/555[\s-]?0142/)),
      looked(10, 'How long is the beginners pottery class?', 'Pottery for beginners. Each class lasts 90 minutes. Clay included.', has(/90[\s-]*min|1\.5[\s-]*h(ou)?rs?\b|hour and a half|one and a half/i)),
    ],
  },
  {
    id: 'clear_table',
    title: { en: 'Make a clear table', ar: 'إعداد جدول واضح' },
    use: 'table',
    text: [
      'When asked to list or compare things that each have two or more facts, answer with a Markdown table: one header row, one row per thing, nothing left out.',
      'Put each unit in the header ("Price (coins)", "Weight (kg)"), never in the cells. Put the name in the first column.',
      'Sort the rows the way they asked, smallest first when they did not say.',
    ].join(' '),
    questions: [
      table(1, 'Compare these bikes, cheapest first: Roost costs 420 coins and weighs 14 kg; Finch 310 coins and 12 kg; Heron 505 coins and 11 kg.', [money, kg], [['Finch', '310', '12'], ['Roost', '420', '14'], ['Heron', '505', '11']]),
      table(2, 'List these walks, shortest first: River loop is 6 km and takes 90 minutes; Hill path 3 km, 70 minutes; Old wall 4 km, 75 minutes.', [km, minutes], [['Hill path', '3', '70'], ['Old wall', '4', '75'], ['River loop', '6', '90']]),
      table(3, 'Show these rooms, most seats first: Amber has 8 seats on floor 2; Cobalt 20 seats on floor 1; Dune 12 seats on floor 3.', [{ header: /seat/i, notInCells: /seat/i }, { header: /floor/i }], [['Cobalt', '20', '1'], ['Dune', '12', '3'], ['Amber', '8', '2']]),
      table(4, 'Put these phone plans side by side, cheapest first: Lite is 5 coins for 10 GB; Max 15 coins for 80 GB; Mid 9 coins for 40 GB.', [money, { header: /\bgb\b|data/i, notInCells: /\bgb\b/i }], [['Lite', '5', '10'], ['Mid', '9', '40'], ['Max', '15', '80']]),
      table(5, 'Compare these laptops, lightest first: Kite weighs 1.2 kg and lasts 9 hours; Owl 1.6 kg, 14 hours; Teal 1.4 kg, 11 hours.', [kg, { header: /hour|\bh\b/i, notInCells: /hour|\bhrs?\b/i }], [['Kite', '1.2', '9'], ['Teal', '1.4', '11'], ['Owl', '1.6', '14']]),
      table(6, 'List these trains, earliest first: Blue leaves at 09:15 and takes 50 minutes; Red 08:40, 65 minutes; Gold 10:05, 45 minutes.', [{ header: /leave|depart/i }, minutes], [['Red', '08:40', '65'], ['Blue', '09:15', '50'], ['Gold', '10:05', '45']]),
      table(7, 'Compare these tents, cheapest first: Nest costs 80 coins and sleeps 2; Lodge 200 coins, sleeps 6; Den 140 coins, sleeps 4.', [money, { header: /sleep|people|persons/i }], [['Nest', '80', '2'], ['Den', '140', '4'], ['Lodge', '200', '6']]),
      table(8, 'Show these plants by water need, least first: Fern takes 500 ml a week and likes shade; Aloe 100 ml, sun; Mint 350 ml, part shade.', [{ header: /\bml\b/i, notInCells: /\bml\b/i }, { header: /light|sun|shade/i }], [['Aloe', '100', 'sun'], ['Mint', '350', 'shade'], ['Fern', '500', 'shade']]),
      table(9, 'Compare these venues, closest first: Hall is 2.4 km away and holds 150 people; Barn 6 km, 90 people; Loft 1.1 km, 60 people.', [km, { header: /people|holds|capacity/i, notInCells: /people/i }], [['Loft', '1.1', '60'], ['Hall', '2.4', '150'], ['Barn', '6', '90']]),
      table(10, 'List these batteries, largest first: Volt holds 3000 mAh and weighs 45 grams; Watt 5000 mAh, 80 grams; Ohm 4000 mAh, 60 grams.', [{ header: /mah/i, notInCells: /mah/i }, { header: /gram|\bg\b/i, notInCells: /gram|\d\s*g\b/i }], [['Watt', '5000', '80'], ['Ohm', '4000', '60'], ['Volt', '3000', '45']]),
    ],
  },
];

export const lessonById = (id: string): Lesson | undefined => LESSONS.find((lesson) => lesson.id === id);

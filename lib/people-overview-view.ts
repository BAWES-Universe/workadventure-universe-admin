/** The People page's words and shapes, with no database in them: the page and its routes read the same ones. */

export type PeopleTab = 'stopped' | 'extra' | 'everyone';
export type StopKind = 'replies' | 'computer' | 'apps' | 'apps_shared' | 'instant' | 'voice' | 'voice_shared' | 'tasks' | 'storage';

export interface PersonRow {
  id: string;
  name: string;
  woka: string[];
  /** While they wait for an answer, what they asked for; otherwise the newest thing that stopped them in the last week. */
  stop: { kind: StopKind; at: string } | null;
  /** When they asked for more, while that waits for an answer. */
  askedAt: string | null;
  extraUntil: string | null;
  /** Their "Request assistance": what about ("Request assistance · Gmail"), and who answered it once someone has. */
  help: { words: string; wordsAr: string; answeredBy: string | null } | null;
}

/** One "Request assistance" as an admin sees it: what stopped and what was written for it, never a chat. */
export interface HelpView {
  id: string;
  /** "Request assistance · Gmail" */
  words: string;
  wordsAr: string;
  title: string;
  line: string | null;
  askedAt: string;
  /** While nobody has answered what they last sent; sent back with an answer so two admins don't both reply. */
  waitingSince: string | null;
  /** Sent back with an answer, so one written over another admin's is refused. */
  seen: string;
  answeredBy: string | null;
  messages: { fromTeam: boolean; text: string; at: string }[];
}

export interface PeopleList {
  people: PersonRow[];
  /** `stopped` is who the tab lists (anyone still waiting, however long); `thisWeek` is who the heading speaks of. */
  counts: { stopped: number; extra: number; thisWeek: number };
  /** There are more than the list shows: search by name or email. */
  more: boolean;
}

export interface PersonDetail {
  id: string;
  name: string;
  woka: string[];
  joined: string;
  bricks: number;
  stop: { kind: StopKind; at: string } | null;
  askedAt: string | null;
  /** The ask that "Say no" answers: the one waiting longest. */
  askId: string | null;
  /** Their requests for assistance that wait, or were answered this week. */
  help: HelpView[];
  /** How much of each limit is used, 0 to 1; null when there is no limit on it. */
  used: { replies: number | null; computer: number | null; files: number | null; apps: number | null };
  /** Every extra they were given: what, and until when (null for one that doesn't end). `endKey` is there while it can be ended. */
  given: { words: string; wordsAr?: string; until: string | null; endKey?: string }[];
  /** The hours in one window of AI replies. */
  windowHours: number;
}

const HELP_ABOUT: Record<string, string> = { apps: 'App use', replies: 'AI replies', computer: 'Computer time', instant: 'Instant Apps', bill: 'A bill', storage: 'Drive space', tasks: 'Goals and tasks' };

const HELP_ABOUT_AR: Record<string, string> = { apps: 'استخدام التطبيقات', replies: 'ردود الذكاء الاصطناعي', computer: 'وقت الكمبيوتر', instant: 'التطبيقات الفورية', bill: 'فاتورة', storage: 'مساحة في Drive', tasks: 'الأهداف والمهام' };

/** The row's words: what a request is about, naming the App when known. One the team began says they wrote back. */
export const helpWords = (about: string, app: string | null, ref: string, ar = false): string =>
  ar
    ? `${ref.startsWith('ask:') ? 'ردّ منهم' : 'طلب مساعدة'} · ${app || HELP_ABOUT_AR[about] || about}`
    : `${ref.startsWith('ask:') ? 'Wrote back' : 'Request assistance'} · ${app || HELP_ABOUT[about] || about}`;

export const STOP_WORDS: Record<StopKind, string> = {
  replies: 'AI replies ran out',
  computer: 'Computer time ran out',
  apps: 'Reached the App limit',
  apps_shared: 'The App limit for everyone was reached',
  instant: 'Instant Apps credit ran out',
  voice: 'Voice minutes ran out',
  voice_shared: 'The voice limit for everyone was reached',
  tasks: 'Universe AI replies for goals and tasks are used up for now',
  storage: 'Asked for more Drive space',
};

export const STOP_WORDS_AR: Record<StopKind, string> = {
  replies: 'نفدت ردود الذكاء الاصطناعي',
  computer: 'نفد وقت الكمبيوتر',
  apps: 'تم بلوغ حدّ استخدام التطبيقات',
  apps_shared: 'تم بلوغ حدّ استخدام التطبيقات للجميع',
  instant: 'نفد رصيد التطبيقات الفورية',
  voice: 'نفدت دقائق الصوت',
  voice_shared: 'تم بلوغ حدّ الصوت للجميع',
  tasks: 'نفدت مؤقتًا ردود Universe AI للأهداف والمهام',
  storage: 'طلب مساحة إضافية في Drive',
};

/** How the page names money given from it when it asks to end it (a counted extra is named by its grant key). */
export const LOT_KEY = 'lot:';

export const GIVE_KINDS = ['replies', 'computer', 'apps', 'instant', 'voice'] as const;
export type GiveKind = (typeof GIVE_KINDS)[number];

/** What each extra is called, and what the typed number counts. */
export const GIVE_WORDS: Record<GiveKind, { name: string; unit: (windowHours: number) => string }> = {
  replies: { name: 'AI replies', unit: (hours) => `more every ${hours} hours` },
  computer: { name: 'Computer time', unit: () => 'US dollars' },
  apps: { name: 'App uses', unit: () => 'US dollars more a month' },
  instant: { name: 'Instant Apps', unit: () => 'US dollars' },
  voice: { name: 'Voice', unit: () => 'minutes more a month' },
};

export const GIVE_WORDS_AR: typeof GIVE_WORDS = {
  replies: { name: 'ردود الذكاء الاصطناعي', unit: (hours) => `ردود إضافية كل ${hours} ساعات` },
  computer: { name: 'وقت الكمبيوتر', unit: () => 'بالدولار الأمريكي' },
  apps: { name: 'استخدام التطبيقات', unit: () => 'دولارات أمريكية إضافية شهريًا' },
  instant: { name: 'التطبيقات الفورية', unit: () => 'بالدولار الأمريكي' },
  voice: { name: 'الصوت', unit: () => 'دقائق إضافية شهريًا' },
};

/** The extra that answers a stop. The limit everyone shares isn't lifted by giving one person more. */
export function giveKindOf(stop: StopKind | null): GiveKind | null {
  // No extra on this form grants Drive space or changes the share reserved for goals and tasks.
  if (stop === 'storage' || stop === 'tasks') return null;
  return stop === null || stop === 'apps_shared' || stop === 'voice_shared' ? 'replies' : stop;
}

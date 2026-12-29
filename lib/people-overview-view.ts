/** The People page's words and shapes, with no database in them: the page and its routes read the same ones. */

export type PeopleTab = 'stopped' | 'extra' | 'everyone';
export type StopKind = 'replies' | 'computer' | 'apps' | 'apps_shared' | 'instant' | 'voice';

export interface PersonRow {
  id: string;
  name: string;
  woka: string[];
  /** While they wait for an answer, what they asked for; otherwise the newest thing that stopped them in the last week. */
  stop: { kind: StopKind; at: string } | null;
  /** When they asked for more, while that waits for an answer. */
  askedAt: string | null;
  extraUntil: string | null;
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
  /** How much of each limit is used, 0 to 1; null when there is no limit on it. */
  used: { replies: number | null; computer: number | null; files: number | null; apps: number | null };
  /** Every extra they were given: what, and until when (null for one that doesn't end). `endKey` is there while it can be ended. */
  given: { words: string; until: string | null; endKey?: string }[];
  /** The hours in one window of AI replies. */
  windowHours: number;
}

export const STOP_WORDS: Record<StopKind, string> = {
  replies: 'AI replies ran out',
  computer: 'Computer time ran out',
  apps: 'Reached the App limit',
  apps_shared: 'The App limit for everyone was reached',
  instant: 'Instant Apps credit ran out',
  voice: 'Voice minutes ran out',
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

/** The extra that answers a stop. The limit everyone shares isn't lifted by giving one person more. */
export const giveKindOf = (stop: StopKind | null): GiveKind => (stop === null || stop === 'apps_shared' ? 'replies' : stop);

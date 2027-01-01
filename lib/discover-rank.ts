/**
 * Discover's ordering rules (31 Dec 2026), with no database in them: who is Trending, Popular and Fresh, and a creation's place in
 * its category. lib/discover-counts.ts reads the signals; everything here only compares them.
 */

/** A number is sent only from here: below it Orbit sends nothing, so an exact small number never leaves the server. */
export const NUMBER_FROM = 5;
/** Trending, Popular and a place all need this many different people. */
export const PEOPLE_FROM = 5;
export const NEW_FOR_MS = 14 * 24 * 60 * 60_000;
/** A row with fewer cards than this stays hidden (a three-item category shows, agreed round 1). */
export const ROW_MIN = 3;
export const ROW_SIZE = 12;
export const PER_MAKER = 2;
/** A place is given once this many creations in a category have PEOPLE_FROM people, from this many makers; the top ten get one. */
export const POOL_ITEMS = 20;
export const POOL_MAKERS = 10;
export const PLACE_TOP = 10;

export type Language = 'en' | 'ar';

export interface Ranked {
  kind: 'artifact' | 'brick_template';
  subjectId: string;
  listingId: string;
  maker: string;
  shelfId: string | null;
  secondShelfId: string | null;
  tags: string[];
  title: string;
  /** A copy and what it was copied from share this, so a row shows one of them. */
  family: string;
  listedAt: Date;
  firstListed: Date;
  /** Different people in the last 30 whole days, and the sum of each one's strongest signal. */
  people30: number;
  score30: number;
  /** The same for the last 7 whole days, and the average week of the three before. */
  people7: number;
  score7: number;
  prior: number;
}

export const shownNumber = (n: number): number | undefined => (n >= NUMBER_FROM ? n : undefined);
export const isNew = (firstListed: Date, now: Date): boolean => now.getTime() - firstListed.getTime() < NEW_FOR_MS;

const newestFirst = (a: Ranked, b: Ranked) => b.listedAt.getTime() - a.listedAt.getTime() || b.listingId.localeCompare(a.listingId);
// Smoothed, so five people after nothing does not beat a hundred after ninety by dividing by zero.
const rise = (item: Ranked) => (item.score7 + PEOPLE_FROM) / (item.prior + PEOPLE_FROM);

export function popularOrder(items: Ranked[]): Ranked[] {
  return items
    .filter((item) => item.people30 >= PEOPLE_FROM)
    .sort((a, b) => b.score30 - a.score30 || b.people30 - a.people30 || newestFirst(a, b));
}

export function trendingOrder(items: Ranked[]): Ranked[] {
  return items
    .filter((item) => item.people7 >= PEOPLE_FROM && rise(item) > 1)
    .sort((a, b) => rise(b) - rise(a) || b.score7 - a.score7 || newestFirst(a, b));
}

// A small stable hash (FNV-1a), so little-seen work takes turns: the order changes by day, not by request.
function turn(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193) >>> 0;
  return hash;
}

const WEEK_MS = 7 * 24 * 60 * 60_000;

/**
 * How many whole weeks before this one were counted, for Trending's "usual week": counting that began partway through a week
 * does not make it one. Three at most, and never divided by nothing.
 */
export const priorWeeks = (since: Date, end: Date) => Math.max(1, Math.min(3, Math.floor((end.getTime() - since.getTime()) / WEEK_MS) - 1));

/**
 * A maker's usual week: the average of the earlier whole weeks in which the work was both on Discover and being counted.
 * `counts` are seven-day totals up to `now`, oldest first, the last being this week. Undefined while there is no such week.
 */
export function usualWeek(counts: number[], firstListed: Date, since: Date, now: Date): number | undefined {
  const counted = now.getTime() - Math.max(firstListed.getTime(), since.getTime());
  const earlier = counts.slice(0, -1).filter((_, i) => (counts.length - i) * WEEK_MS <= counted);
  return earlier.length ? Math.floor(earlier.reduce((sum, n) => sum + n, 0) / earlier.length) : undefined;
}

/** New and little-seen work: what is new first, then what fewest people have seen, taking turns by day. */
export function freshOrder(items: Ranked[], now: Date): Ranked[] {
  const day = now.toISOString().slice(0, 10);
  return items
    .filter((item) => isNew(item.firstListed, now) || item.people30 < PEOPLE_FROM)
    .sort(
      (a, b) =>
        Number(isNew(b.firstListed, now)) - Number(isNew(a.firstListed, now)) ||
        Math.min(a.people30, PEOPLE_FROM) - Math.min(b.people30, PEOPLE_FROM) ||
        turn(day + a.subjectId) - turn(day + b.subjectId),
    );
}

const ARABIC = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;
/** The reader's language first, each half keeping its order. Read from the title: nothing else says what language a work is in. */
export function languageFirst(items: Ranked[], language: Language | undefined): Ranked[] {
  if (!language) return items;
  const mine = (item: Ranked) => ARABIC.test(item.title) === (language === 'ar');
  return [...items.filter(mine), ...items.filter((item) => !mine(item))];
}

/** One row of the front page: at most two per maker, one of a work and its copies, and nothing at all when there is too little. */
export function rowOf(ordered: Ranked[], language?: Language): Ranked[] {
  const makers = new Map<string, number>();
  const families = new Set<string>();
  const row: Ranked[] = [];
  for (const item of languageFirst(ordered, language)) {
    const count = makers.get(item.maker) ?? 0;
    if (count >= PER_MAKER || families.has(item.family)) continue;
    makers.set(item.maker, count + 1);
    families.add(item.family);
    row.push(item);
    if (row.length === ROW_SIZE) break;
  }
  return row.length >= ROW_MIN ? row : [];
}

/** The front page's three rows, creations only (templates have their own). */
export function frontRows(all: Ranked[], now: Date, language?: Language) {
  const creations = all.filter((item) => item.kind === 'artifact');
  const trending = rowOf(trendingOrder(creations), language);
  const shown = new Set(trending.map((item) => item.subjectId));
  const fresh = rowOf(freshOrder(creations.filter((item) => !shown.has(item.subjectId)), now), language);
  return { trending, fresh, popular: rowOf(popularOrder(creations), language) };
}

export type Sort = 'popular' | 'trending' | 'fresh';

/**
 * A "See all", or a category in the order asked for. Without a category only what qualifies is listed; inside one everything stays,
 * with what does not qualify after, newest first.
 */
export function sorted(all: Ranked[], sort: Sort, now: Date, shelf?: string, tag?: string, language?: Language): Ranked[] {
  const within = all.filter(
    (item) =>
      (shelf ? item.shelfId === shelf || item.secondShelfId === shelf : item.kind === 'artifact') && (!tag || item.tags.includes(tag)),
  );
  const first = sort === 'popular' ? popularOrder([...within]) : sort === 'trending' ? trendingOrder([...within]) : freshOrder([...within], now);
  const ordered = languageFirst(first, language);
  if (!shelf) return ordered;
  const taken = new Set(ordered);
  return [...ordered, ...within.filter((item) => !taken.has(item)).sort(newestFirst)];
}

const enough = (pool: Ranked[]) => pool.length >= POOL_ITEMS && new Set(pool.map((item) => item.maker)).size >= POOL_MAKERS;
const AGES = [30, 90];
const ageOf = (item: Ranked, now: Date) => AGES.filter((days) => now.getTime() - item.firstListed.getTime() > days * 24 * 60 * 60_000).length;

/** Each key's answer is worked out once. */
function kept<T>(work: (key: string) => T): (key: string) => T {
  const done = new Map<string, T>();
  return (key) => {
    if (!done.has(key)) done.set(key, work(key));
    return done.get(key)!;
  };
}

/** Places and percentiles over one set of rankings: each category is gathered and sorted once, however many works are asked about. */
export function standings(all: Ranked[], now: Date) {
  const creations = new Map(all.filter((item) => item.kind === 'artifact').map((item) => [item.subjectId, item]));
  const pools = new Map<string, Ranked[]>();
  for (const item of creations.values()) {
    if (!item.shelfId || item.people30 < PEOPLE_FROM) continue;
    const pool = pools.get(item.shelfId);
    if (pool) pool.push(item);
    else pools.set(item.shelfId, [item]);
  }

  // The top ten of a category with enough in it: each one's rank by this week's signals
  const ranksOf = kept((shelfId) => {
    const pool = pools.get(shelfId) ?? [];
    if (!enough(pool)) return new Map<Ranked, number>();
    const top = pool
      .filter((item) => item.people7 >= PEOPLE_FROM)
      .sort((a, b) => b.score7 - a.score7 || b.people7 - a.people7 || a.firstListed.getTime() - b.firstListed.getTime())
      .slice(0, PLACE_TOP);
    return new Map(top.map((item, i) => [item, i + 1]));
  });
  // One category's work of about the same age: how many there are, and how many have fewer people than each count
  const peersOf = kept((key) => {
    const [age, shelfId] = [Number(key.slice(0, 1)), key.slice(2)];
    const peers = (pools.get(shelfId) ?? []).filter((item) => ageOf(item, now) === age);
    if (!enough(peers)) return undefined;
    const fewer = new Map<number, number>();
    peers
      .map((item) => item.people30)
      .sort((a, b) => a - b)
      .forEach((people, i) => {
        if (!fewer.has(people)) fewer.set(people, i);
      });
    return { size: peers.length, fewer };
  });

  return {
    /** "#3 in Games this week" */
    placeOf(subjectId: string): { rank: number; shelfId: string } | undefined {
      const item = creations.get(subjectId);
      if (!item?.shelfId) return undefined;
      const rank = ranksOf(item.shelfId).get(item);
      return rank ? { rank, shelfId: item.shelfId } : undefined;
    },
    /**
     * "Ahead of 8 in 10 games", next to work in the same category and about as old, this month. Only from the middle up: below
     * it the maker sees their own progress and nothing about others.
     */
    aheadOf(subjectId: string): { tenths: number; shelfId: string } | undefined {
      const item = creations.get(subjectId);
      if (!item?.shelfId || item.people30 < PEOPLE_FROM) return undefined;
      const peers = peersOf(`${ageOf(item, now)}:${item.shelfId}`);
      if (!peers) return undefined;
      const share = (peers.fewer.get(item.people30) ?? 0) / (peers.size - 1);
      return share >= 0.5 ? { tenths: Math.min(9, Math.floor(share * 10)), shelfId: item.shelfId } : undefined;
    },
  };
}

export const placeOf = (all: Ranked[], subjectId: string) => standings(all, new Date()).placeOf(subjectId);
export const aheadOf = (all: Ranked[], subjectId: string, now: Date) => standings(all, now).aheadOf(subjectId);

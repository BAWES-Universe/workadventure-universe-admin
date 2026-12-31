import { aheadOf, freshOrder, placeOf, rowOf, sorted, trendingOrder, type Ranked, priorWeeks, usualWeek } from '@/lib/discover-rank';

const now = new Date('2026-12-31T12:00:00Z');
const ago = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60_000);
function item(n: number, over: Partial<Ranked> = {}): Ranked {
  return {
    kind: 'artifact', subjectId: 'work' + n, listingId: 'listing' + String(n).padStart(3, '0'), maker: 'maker' + n, shelfId: 'games',
    secondShelfId: null, tags: [], title: 'Work ' + n, family: 'work' + n, listedAt: ago(20), firstListed: ago(20),
    people30: 0, score30: 0, people7: 0, score7: 0, prior: 0, ...over,
  };
}
const busy = (n: number, people: number) => item(n, { people30: people, score30: people, people7: people, score7: people });

describe('Discover ordering', () => {
  it('gives a place only once twenty creations of ten makers have five people, and only to the top ten', () => {
    const pool = Array.from({ length: 20 }, (_, i) => busy(i, 30 - i));
    expect(placeOf(pool, 'work2')).toEqual({ rank: 3, shelfId: 'games' });
    expect(placeOf(pool, 'work9')).toEqual({ rank: 10, shelfId: 'games' });
    expect(placeOf(pool, 'work10')).toBeUndefined();
    expect(placeOf(pool.slice(1), 'work2')).toBeUndefined();
    expect(placeOf(pool.map((one, i) => ({ ...one, maker: 'maker' + (i % 9) })), 'work2')).toBeUndefined();
  });

  it('says how far ahead only from the middle up, against work about as old', () => {
    const pool = Array.from({ length: 21 }, (_, i) => busy(i, 5 + i));
    expect(aheadOf(pool, 'work20', now)).toEqual({ tenths: 9, shelfId: 'games' });
    expect(aheadOf(pool, 'work16', now)).toEqual({ tenths: 8, shelfId: 'games' });
    expect(aheadOf(pool, 'work9', now)).toBeUndefined();
    const older = pool.map((one, i) => (i === 20 ? one : { ...one, firstListed: ago(60) }));
    expect(aheadOf(older, 'work20', now)).toBeUndefined();
  });

  it('calls a creation Trending only when its week beats its usual one', () => {
    const rising = item(1, { people7: 6, score7: 6 });
    const steady = item(2, { people7: 90, score7: 90, prior: 100 });
    const small = item(3, { people7: 4, score7: 16 });
    expect(trendingOrder([steady, small, rising]).map((one) => one.subjectId)).toEqual(['work1']);
  });

  it('shows at most two of a maker and one of a work and its copies, the reader’s language first', () => {
    const one = [1, 2, 3].map((n) => item(n, { maker: 'sara' }));
    const copy = item(5, { family: 'work4' });
    const row = rowOf([...one, item(4), copy, item(6, { title: 'متاهة' })], 'ar');
    expect(row.map((each) => each.subjectId)).toEqual(['work6', 'work1', 'work2', 'work4']);
    expect(rowOf([item(1), item(2)])).toEqual([]);
  });

  it('puts new work first among the little-seen, and keeps a whole category under a sort', () => {
    const fresh = item(1, { firstListed: ago(1), listedAt: ago(1) });
    const unseen = item(2);
    const known = busy(3, 9);
    expect(freshOrder([known, unseen, fresh], now).map((one) => one.subjectId)).toEqual(['work1', 'work2']);
    expect(sorted([unseen, fresh, known], 'popular', now, 'games').map((one) => one.subjectId)).toEqual(['work3', 'work1', 'work2']);
    expect(sorted([unseen, fresh, known], 'popular', now).map((one) => one.subjectId)).toEqual(['work3']);
  });
});

describe('weeks from before counting began', () => {
  const now = new Date('2027-02-01T00:00:00Z');
  const ago = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60_000);

  it('are left out of a usual week', () => {
    // Counting began two weeks ago: only last week was counted whole
    expect(usualWeek([0, 0, 0, 20, 20], ago(100), ago(14), now)).toBe(20);
    expect(usualWeek([0, 0, 0, 0, 20], ago(100), ago(6), now)).toBeUndefined();
    expect(usualWeek([4, 8, 12, 16, 20], ago(100), ago(100), now)).toBe(10);
    // A new listing has its own start
    expect(usualWeek([0, 0, 0, 9, 9], ago(14), ago(100), now)).toBe(9);
  });

  it('are not divided into Trending', () => {
    expect(priorWeeks(ago(0), now)).toBe(1);
    expect(priorWeeks(ago(14), now)).toBe(1);
    expect(priorWeeks(ago(21), now)).toBe(2);
    expect(priorWeeks(ago(28), now)).toBe(3);
    expect(priorWeeks(ago(400), now)).toBe(3);
  });
});

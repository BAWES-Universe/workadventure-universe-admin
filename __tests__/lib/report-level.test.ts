import { gotWorse, personOf, quietEnough, rate, type LevelReport } from '@/lib/report-level';

const now = new Date('2026-12-30T12:00:00Z');
const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
const r = (person: string, effect = 'stopped', days = 1, more: Partial<LevelReport> = {}): LevelReport => ({ person, effect, at: ago(days), ...more });
const problem = (more: Partial<{ kind: string; cameBack: boolean; firstSeenAt: Date; stoppedEver: boolean }> = {}) => ({ kind: 'problem', cameBack: false, firstSeenAt: ago(3), ...more });

describe('the level rule on made-up cases', () => {
  const cases: [string, LevelReport[], Parameters<typeof rate>[1], string | null][] = [
    ['one person stopped once', [r('a')], problem(), 'medium'],
    ['one person stopped ten times', Array.from({ length: 10 }, () => r('a')), problem(), 'medium'],
    ['three people stopped', [r('a'), r('b'), r('c')], problem(), 'high'],
    ['three people stopped, two weeks ago', [r('a', 'stopped', 15), r('b', 'stopped', 15), r('c', 'stopped', 15)], problem({ firstSeenAt: ago(15) }), 'medium'],
    ['stopped long ago, only quiet reads since', [r('a', 'slowed')], problem({ stoppedEver: true }), 'medium'],
    ['came back and stopped two', [r('a'), r('b')], problem({ cameBack: true }), 'high'],
    ['came back and stopped one', [r('a')], problem({ cameBack: true }), 'medium'],
    ['two people slowed', [r('a', 'slowed'), r('b', 'slowed')], problem(), 'low'],
    ['three people slowed', [r('a', 'slowed'), r('b', 'slowed'), r('c', 'slowed')], problem(), 'medium'],
    ['three said stopped but the step then worked', ['a', 'b', 'c'].map((p) => r(p, 'stopped', 1, { workedLater: true })), problem(), 'medium'],
    ['one person, couldn’t confirm it was saved', [r('a', 'slowed', 1, { fact: 'unsaved' })], problem(), 'high'],
    ['the same, reported three weeks ago and still open', [r('a', 'slowed', 21, { fact: 'unsaved' })], problem({ firstSeenAt: ago(21) }), 'high'],
    ['many guests are one person', ['guests', 'guests', 'guests', 'guests'].map((p) => r(p)), problem(), 'medium'],
    ['an idea asked by five', ['a', 'b', 'c', 'd', 'e'].map((p) => r(p, 'idea')), problem({ kind: 'idea' }), null],
  ];
  it.each(cases)('%s', (_name, reports, of, level) => expect(rate(reports, of, now).level).toBe(level));

  it('counts one person once across one owner’s Bricks, and the guests of one owner as one', () => {
    expect(personOf({ personKey: null, ownerHash: null, ownerId: 'o1', botId: 'b1' })).toBe(personOf({ personKey: null, ownerHash: null, ownerId: 'o1', botId: 'b2' }));
    expect(personOf({ personKey: 'p:x', ownerHash: 'h', ownerId: 'o1', botId: 'b1' })).toBe('o:o1');
    expect(personOf({ personKey: 'g:1', ownerHash: null, ownerId: 'o1', botId: 'b1' })).toBe(personOf({ personKey: 'g:2', ownerHash: null, ownerId: 'o1', botId: 'b2' }));
    expect(personOf({ personKey: 'g:1', ownerHash: null, ownerId: 'o2', botId: 'b3' })).toBe('g:o2');
  });

  it('marks Rising without changing the level', () => {
    const three = [r('a', 'slowed'), r('a', 'slowed'), r('a', 'slowed')];
    expect(rate(three, problem({ firstSeenAt: ago(2) }), now)).toMatchObject({ rising: false, level: 'low' });
    expect(rate(three, problem({ firstSeenAt: ago(20) }), now)).toMatchObject({ rising: true, level: 'low' });
    expect(rate([...three, r('a', 'slowed', 8), r('a', 'slowed', 9)], problem(), now).rising).toBe(true);
    expect(rate([...three, r('a', 'slowed', 8), r('a', 'slowed', 9), r('a', 'slowed', 10)], problem(), now).rising).toBe(false);
  });

  it('says how many reports it stopped, over all of them', () => {
    expect(rate([r('a'), r('b', 'slowed'), r('c', 'stopped', 20)], problem({ firstSeenAt: ago(20) }), now).stoppedReports).toBe(2);
  });

  it('brings an ignored problem back only when it gets worse', () => {
    expect(gotWorse({ level: 'low', people: 1 }, { level: 'low', newPeople: 1 })).toBe(false);
    expect(gotWorse({ level: 'low', people: 1 }, { level: 'low', newPeople: 2 })).toBe(true);
    expect(gotWorse({ level: 'medium', people: 5 }, { level: 'medium', newPeople: 4 })).toBe(false);
    expect(gotWorse({ level: 'medium', people: 5 }, { level: 'high', newPeople: 1 })).toBe(true);
  });

  it('closes only quiet Low and Medium problems nobody is on', () => {
    const quiet = { state: 'new', kind: 'problem', level: 'low' as const, lastSeenAt: ago(30) };
    expect(quietEnough(quiet, now)).toBe(true);
    expect(quietEnough({ ...quiet, lastSeenAt: ago(29) }, now)).toBe(false);
    expect(quietEnough({ ...quiet, level: 'high' }, now)).toBe(false);
    expect(quietEnough({ ...quiet, state: 'working' }, now)).toBe(false);
    expect(quietEnough({ ...quiet, kind: 'idea' }, now)).toBe(false);
  });
});

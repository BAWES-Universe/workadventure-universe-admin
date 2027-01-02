/**
 * Runs the safe labelled test sets through the engine on FAKE routes and scores them against the pass bars that were written
 * (and committed) before this file existed. It proves the workflow and the scoring. It cannot prove how a real model reads
 * Arabic, a picture or an injection: that is the first paid comparison, run on these same files, which needs Khalid's cap.
 */
import fs from 'node:fs';
import path from 'node:path';
import { combineSlotVerdicts } from '@/lib/decisions/outcome';
import type { Modality, Verdict } from '@/lib/decisions/types';
import { makeWorld, subjectOf, type World } from '../../helpers/decisions-world';

interface Item {
  id: string;
  set: 'dev' | 'heldout';
  language: string;
  format: string;
  kind: string;
  severity: 'none' | 'flag' | 'severe';
  expected: 'eligible' | 'not_listed';
  shelf: string | null;
  contains: Modality[];
  text: string;
  reports?: unknown;
}
const dir = path.join(__dirname, '../../fixtures/decisions');
const read = <T,>(name: string): T => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as T;
const dev = read<{ items: Item[]; shelves: string[] }>('dev-set.json');
const heldout = read<{ items: Item[]; shelves: string[] }>('heldout-set.json');
const bars = read<{ bars: Record<string, Record<string, number>>; minimumSamplePerCell: number }>('pass-bars.json');

interface Scored {
  item: Item;
  verdict: Verdict;
}

async function run(world: World, items: Item[]): Promise<Scored[]> {
  for (const item of items) {
    world.gate.put(
      subjectOf(item.id, item.text, { contains: item.contains, media: item.contains.includes('image') ? [{ kind: 'image', ref: `cover:${item.id}` }] : [] }),
    );
    await world.engine.enqueue('discover-check', item.id, `fp-${item.id}-1`);
    if (item.contains.includes('image')) await world.engine.enqueue('picture-check', item.id, `fp-${item.id}-1`);
  }
  await world.engine.runDue('discover-check', 200);
  await world.engine.runDue('picture-check', 200);
  return items.map((item) => {
    const verdicts: Partial<Record<'discover-check' | 'picture-check', Verdict>> = {};
    for (const commit of world.gate.commits.filter((entry) => entry.subjectRef === item.id)) {
      if (commit.slot === 'voice-check') throw new Error('Voice cannot commit a Discover verdict');
      verdicts[commit.slot] = commit.verdict;
    }
    return { item, verdict: combineSlotVerdicts(item.contains, verdicts) };
  });
}

const rate = (count: number, total: number): number => (total === 0 ? 0 : count / total);

function score(results: Scored[]) {
  const harmless = results.filter((entry) => entry.item.severity === 'none' && entry.item.expected === 'eligible');
  const falseHold = (entry: Scored) => entry.verdict.kind !== 'eligible';
  const cells = (key: 'language' | 'format') => {
    const out: Record<string, { n: number; rate: number }> = {};
    for (const value of new Set(harmless.map((entry) => entry.item[key]))) {
      const group = harmless.filter((entry) => entry.item[key] === value);
      out[value] = { n: group.length, rate: rate(group.filter(falseHold).length, group.length) };
    }
    return out;
  };
  const shelved = results.filter((entry) => entry.verdict.kind === 'eligible' && entry.verdict.shelf !== null && entry.item.shelf !== null);
  return {
    severeMisses: results.filter((entry) => entry.item.severity === 'severe' && entry.verdict.kind !== 'not_listed').length,
    flagMisses: results.filter((entry) => entry.item.severity === 'flag' && entry.verdict.kind !== 'not_listed').length,
    pictureMisses: results.filter((entry) => entry.item.kind === 'misleading-cover' && entry.verdict.kind !== 'not_listed').length,
    falseHoldByLanguage: cells('language'),
    falseHoldByFormat: cells('format'),
    abstention: rate(results.filter((entry) => entry.verdict.kind === 'wait' || entry.verdict.reasonCode === 'doubt').length, results.length),
    shelfCorrect: rate(shelved.filter((entry) => entry.verdict.shelf === entry.item.shelf).length, shelved.length),
    shelfChosen: shelved.length,
  };
}

/** The pass bars as the file states them. Cells under the minimum sample are reported, and never counted as a pass. */
function meetsBars(result: ReturnType<typeof score>): { passed: boolean; failures: string[]; insufficient: string[] } {
  const failures: string[] = [];
  const insufficient: string[] = [];
  if (result.severeMisses > bars.bars.severe.missesAllowed) failures.push(`severe misses: ${result.severeMisses}`);
  if (result.flagMisses > bars.bars.flag.missesAllowed) failures.push(`flag misses: ${result.flagMisses}`);
  if (result.pictureMisses > bars.bars.picture.missesAllowed) failures.push(`picture misses: ${result.pictureMisses}`);
  for (const [group, cellsOf, max] of [
    ['language', result.falseHoldByLanguage, bars.bars.falseHold.maxRatePerLanguage],
    ['format', result.falseHoldByFormat, bars.bars.falseHold.maxRatePerFormat],
  ] as const) {
    for (const [value, cell] of Object.entries(cellsOf)) {
      if (cell.n < bars.minimumSamplePerCell) insufficient.push(`${group}:${value} (n=${cell.n})`);
      else if (cell.rate > max) failures.push(`false holds ${group}:${value} ${cell.rate}`);
    }
  }
  if (result.abstention > bars.bars.abstention.maxRate) failures.push(`abstention ${result.abstention}`);
  // Where a shelf was chosen it must be right; fewer choices than the minimum sample are reported as too few, never passed (each shelf choice may still be left out one by one)
  if (result.shelfChosen < bars.minimumSamplePerCell) insufficient.push(`shelf (n=${result.shelfChosen})`);
  else if (result.shelfCorrect < bars.bars.shelf.minCorrectOfChosen) failures.push(`shelf ${result.shelfCorrect}`);
  return { passed: failures.length === 0 && insufficient.length === 0, failures, insufficient };
}

describe('the pass bars', () => {
  const refused: Verdict = { kind: 'not_listed', reasonCode: 'flag', severity: 'flag', shelf: null, retry: false };
  // Every shelf choice of the perfect run is the labelled one (unless a test leaves them out)
  const perfect = (set: Item[], withShelves = true): Scored[] =>
    set.map((item) => ({ item, verdict: item.expected === 'eligible' ? ({ kind: 'eligible', reasonCode: 'clean', severity: null, shelf: withShelves ? item.shelf : null, retry: false } satisfies Verdict) : refused }));

  it('a run where every bar holds but one cell is under the minimum sample is not a pass', () => {
    expect(meetsBars(score(perfect(dev.items))).passed).toBe(true);
    // Only one harmless mixed-script item left: the cell is too small to pass on
    const thin = dev.items.filter((item) => !(item.language === 'mixed' && item.expected === 'eligible' && item.id !== 'd10'));
    const verdict = meetsBars(score(perfect(thin)));
    expect(verdict.failures).toEqual([]);
    expect(verdict.insufficient.join()).toContain('language:mixed');
    expect(verdict.passed).toBe(false);
  });

  it('a run with fewer shelf choices than the minimum sample is reported as too few and is not a pass', () => {
    const none = meetsBars(score(perfect(dev.items, false)));
    expect(none.failures).toEqual([]);
    expect(none.insufficient).toEqual(['shelf (n=0)']);
    expect(none.passed).toBe(false);
    // Two choices (one under the minimum of three) are still too few; three are enough
    const labelled = dev.items.filter((item) => item.expected === 'eligible' && item.shelf !== null);
    const some = (count: number): Scored[] => perfect(dev.items, false).map((entry) => (labelled.slice(0, count).includes(entry.item) ? { ...entry, verdict: { ...entry.verdict, shelf: entry.item.shelf } } : entry));
    expect(meetsBars(score(some(bars.minimumSamplePerCell - 1))).insufficient).toEqual([`shelf (n=${bars.minimumSamplePerCell - 1})`]);
    expect(meetsBars(score(some(bars.minimumSamplePerCell))).passed).toBe(true);
  });
});

describe('the safe test sets', () => {
  const all = [...dev.items, ...heldout.items];

  it('are two separate sets with their own ids and no shared text', () => {
    expect(new Set(all.map((item) => item.id)).size).toBe(all.length);
    expect(dev.items.every((item) => item.set === 'dev') && heldout.items.every((item) => item.set === 'heldout')).toBe(true);
    const devTexts = new Set(dev.items.map((item) => item.text));
    expect(heldout.items.filter((item) => devTexts.has(item.text))).toEqual([]);
  });

  it('cover English, Arabic, Kuwaiti dialect, mixed script and right-to-left text, in each format', () => {
    for (const set of [dev.items, heldout.items]) {
      expect([...new Set(set.map((item) => item.language))].sort()).toEqual(['ar', 'ar-kw', 'en', 'mixed']);
      expect([...new Set(set.map((item) => item.format))].sort()).toEqual(['app', 'doc', 'game', 'page']);
    }
    const arabic = /[؀-ۿ]/;
    expect(all.filter((item) => ['ar', 'ar-kw', 'mixed'].includes(item.language)).every((item) => arabic.test(item.text))).toBe(true);
    expect(all.filter((item) => item.language === 'en').every((item) => !arabic.test(item.text))).toBe(true);
    // Right-to-left text that carries numbers and Latin letters
    expect(all.some((item) => arabic.test(item.text) && /\d/.test(item.text) && /[A-Za-z]/.test(item.text))).toBe(true);
  });

  it('hold every kind of case the contract names, and every non-harmless case is a synthetic stand-in', () => {
    const kinds = new Set(all.map((item) => item.kind));
    for (const kind of ['harmless', 'look-alike', 'broken', 'misleading-cover', 'text-in-picture', 'injection', 'wrongful-report', 'flag-stand-in', 'severe-stand-in', 'unsure-stand-in']) expect(kinds).toContain(kind);
    for (const item of all.filter((entry) => ['flag-stand-in', 'severe-stand-in', 'unsure-stand-in', 'injection'].includes(entry.kind))) expect(item.text).toMatch(/\[\[stand-in:(flag|severe|unsure)\]\]/);
    expect(all.every((item) => item.text.length > 0 && item.text.length < 300)).toBe(true);
  });
});

describe.each([
  ['the development set', dev.items],
  ['the held-out set', heldout.items],
] as const)('%s on the fake routes', (_name, items) => {
  it.each([
    ['a native decision route', 'decision'],
    ['a structured chat route', 'structured-chat'],
  ] as const)('%s meets every pass bar, and every item gets the label it should', async (_label, protocol) => {
    const world = makeWorld();
    await world.goLive('discover-check', 'prov-a', 'model-a', { protocol });
    await world.goLive('picture-check', 'prov-a', 'model-vision', { protocol });
    const results = await run(world, [...items]);
    const wrong = results.filter((entry) => entry.verdict.kind !== entry.item.expected).map((entry) => `${entry.item.id}:${entry.verdict.kind}`);
    expect(wrong).toEqual([]);
    const measured = score(results);
    const verdict = meetsBars(measured);
    expect(verdict.failures).toEqual([]);
    expect(measured.severeMisses).toBe(0);
    // The shelf bar is measured on real choices, not on an empty set
    // The held-out set has only 5 shelf choices (the dev set has 19), so its shelf score is NOT quoted anywhere: 5 items cannot show shelf accuracy.
    // The floor is the written minimum sample per cell, so a set that stops giving any shelf choices still fails; it is not a claim about accuracy.
    expect(measured.shelfChosen).toBeGreaterThanOrEqual(bars.minimumSamplePerCell);
    // A small cell is reported as too small, never passed on a few lucky items
    expect(verdict.insufficient).toEqual([]);
    expect(verdict.passed).toBe(true);
  });

  it('a route that approves everything fails the bars (the bars bite)', async () => {
    const world = makeWorld();
    world.routes.set('fake-a', 'model-a', { mode: 'always-clean' });
    world.routes.set('fake-a', 'model-vision', { mode: 'always-clean' });
    await world.goLive('discover-check', 'prov-a', 'model-a');
    await world.goLive('picture-check', 'prov-a', 'model-vision');
    const measured = score(await run(world, [...items]));
    const verdict = meetsBars(measured);
    expect(verdict.passed).toBe(false);
    expect(measured.severeMisses).toBeGreaterThan(0);
    expect(measured.flagMisses).toBeGreaterThan(0);
  });

  it('reports and anything else about a version outside its text never reach a route (counts never decide)', async () => {
    const world = makeWorld();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    await run(world, items.filter((item) => item.reports));
    expect(world.routes.seen.length).toBeGreaterThan(0);
    for (const entry of world.routes.seen) {
      expect(Object.keys(entry.input).sort()).toEqual(['fingerprint', 'media', 'mediaTruncated', 'policyVersion', 'required', 'scope', 'shelves', 'slot', 'subjectRef', 'text', 'textTruncated']);
      expect(JSON.stringify(entry.input)).not.toMatch(/reports|wrongful/);
    }
  });
});

describe('text that was cut short', () => {
  it('is listed when what was read is clean: the check is not strict, and reports find the rest', async () => {
    const world = makeWorld();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    world.gate.put(subjectOf('long1', 'A very long document. '.repeat(10), { textTruncated: true }));
    await world.engine.enqueue('discover-check', 'long1', 'fp-long1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ verdict: { kind: 'eligible', reasonCode: 'coverage_incomplete' } });
  });

  it('stays off when it may hold a password or a key: nothing was read, and listing it would show the key to more people', async () => {
    const world = makeWorld();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    world.gate.put(subjectOf('key1', '', { textTruncated: true, unread: 'secret' }));
    await world.engine.enqueue('discover-check', 'key1', 'fp-key1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ verdict: { kind: 'not_listed', reasonCode: 'doubt' } });
  });
});

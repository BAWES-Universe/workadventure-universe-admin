/**
 * Instant stops itself on a fault and comes back by itself: after its wait the next ask lifts the stop, and a price fault is lifted
 * only once the price list is read and nothing is higher than the table's. A super admin can also ask for a restart at once, and a
 * stop made by hand waits for that. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database.
 */
import { prisma } from '@/lib/db';
import type { ReadyMadeAdapter } from '@/lib/app-adapter/types';
import { instantPauseNow, restartInstant } from '@/lib/instant/recover';
import { claimInstantRetry, getInstantPause, pauseInstant, resumeInstant, saveInstantLimits } from '@/lib/instant/state';
import { instantListedPrices } from '@/lib/instant/values';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const MINUTE = 60_000;
const later = (minutes: number) => new Date(Date.now() + minutes * MINUTE);

type Listing = 'as_listed' | 'higher' | 'unreadable' | 'gone' | 'one_gone';

/** An adapter whose price list answers as told; `asked` counts the reads. */
function prices(listing: () => Listing) {
  const asked = jest.fn();
  const adapter = {
    instant: {
      tool: async (tool: string) => {
        asked(tool);
        if (listing() === 'unreadable') throw new Error('down');
        if (listing() === 'gone' || (listing() === 'one_gone' && tool === instantListedPrices()[0].tool)) return null;
        const row = instantListedPrices().find((one) => one.tool === tool)!;
        return { instantSupported: true, priceWords: listing() === 'higher' ? '$999 per call' : row.listed };
      },
    },
  } as unknown as ReadyMadeAdapter;
  return { adapter, asked };
}

const clean = () => prisma.appSetting.deleteMany({ where: { key: { in: ['instant-limits', 'instant-state', 'instant-held-tools'] } } });

run('Instant comes back by itself', () => {
  let quiet: jest.SpyInstance[] = [];
  beforeEach(async () => {
    quiet = [jest.spyOn(console, 'error').mockImplementation(() => undefined), jest.spyOn(console, 'warn').mockImplementation(() => undefined)];
    await clean();
    await saveInstantLimits({ pauseWindowMinutes: 30 }, 'admin');
  });
  afterEach(() => quiet.forEach((spy) => spy.mockRestore()));
  afterAll(async () => {
    await clean();
    await prisma.$disconnect();
  });

  it.each([['failure_rate', 30], ['provider_empty', 5]] as const)('stays stopped for its whole wait after %s (%i minutes), then the next ask lifts it, counting only runs from then', async (reason, wait) => {
    await pauseInstant(reason);
    const { adapter, asked } = prices(() => 'as_listed');
    expect(await instantPauseNow(later(wait - 1), adapter)).toMatchObject({ paused: true, reason });
    const back = later(wait + 1);
    expect(await instantPauseNow(back, adapter)).toMatchObject({ paused: false, resumedAt: back.toISOString() });
    expect(asked).not.toHaveBeenCalled();
  });

  it('a try that a later try has taken over lifts nothing', async () => {
    await pauseInstant('price_drift');
    const { adapter: listed } = prices(() => 'as_listed');
    let taken = false;
    const slow = {
      instant: {
        tool: async (tool: string) => {
          // This read is so slow that its wait ran out and another ask took the next try
          if (!taken) {
            taken = true;
            await claimInstantRetry(await getInstantPause(), later(62), 30);
          }
          return listed.instant!.tool(tool);
        },
      },
    } as unknown as ReadyMadeAdapter;
    expect(await instantPauseNow(later(31), slow)).toMatchObject({ paused: true, reason: 'price_drift' });
  });

  it.each(['price_drift', 'price_over_top'])('after %s it comes back only once no price is higher than the table’s', async (reason) => {
    await pauseInstant(reason);
    let listing: Listing = 'higher';
    const { adapter, asked } = prices(() => listing);
    expect(await instantPauseNow(later(29), adapter)).toMatchObject({ paused: true });
    expect(asked).not.toHaveBeenCalled();
    expect(await instantPauseNow(later(31), adapter)).toMatchObject({ paused: true, reason });
    // The try is not made again until another window has passed
    const reads = asked.mock.calls.length;
    listing = 'as_listed';
    expect(await instantPauseNow(later(40), adapter)).toMatchObject({ paused: true });
    expect(asked.mock.calls.length).toBe(reads);
    listing = 'unreadable';
    expect(await instantPauseNow(later(62), adapter)).toMatchObject({ paused: true });
    listing = 'gone';
    expect(await instantPauseNow(later(93), adapter)).toMatchObject({ paused: true });
    listing = 'as_listed';
    expect(await instantPauseNow(later(124), adapter)).toMatchObject({ paused: false });
  });

  it('waits twice as long each time a run costs too much again, however many of its runs settle, and forgets after a week', async () => {
    const { adapter } = prices(() => 'as_listed');
    await pauseInstant('price_over_top');
    await pauseInstant('price_over_top');
    expect(await getInstantPause()).toMatchObject({ strikes: 1 });
    expect(await instantPauseNow(later(31), adapter)).toMatchObject({ paused: false, strikes: 1 });
    await pauseInstant('price_over_top');
    expect(await getInstantPause()).toMatchObject({ strikes: 2 });
    expect(await instantPauseNow(later(59), adapter)).toMatchObject({ paused: true });
    expect(await instantPauseNow(later(61), adapter)).toMatchObject({ paused: false, strikes: 2 });
    await prisma.appSetting.update({ where: { key: 'instant-state' }, data: { value: { paused: false, strikes: 2, struckAt: later(-8 * 24 * 60).toISOString() } } });
    await pauseInstant('price_over_top');
    expect(await getInstantPause()).toMatchObject({ strikes: 1 });
  });

  it('does not keep every tool stopped because the provider dropped one', async () => {
    await pauseInstant('price_drift');
    const { adapter } = prices(() => 'one_gone');
    expect(await instantPauseNow(later(31), adapter)).toMatchObject({ paused: false });
  });

  it('keeps the longer wait when a price-list stop takes over from an over-price one, and tries again a plain window after a failed check', async () => {
    await prisma.appSetting.create({ data: { key: 'instant-state', value: { paused: false, strikes: 2, struckAt: new Date().toISOString() } } });
    await pauseInstant('price_over_top');
    await pauseInstant('price_drift');
    expect(await getInstantPause()).toMatchObject({ reason: 'price_drift', strikes: 3 });
    let listing: Listing = 'unreadable';
    const { adapter, asked } = prices(() => listing);
    // Third time in a row: 30 minutes doubled twice
    expect(await instantPauseNow(later(119), adapter)).toMatchObject({ paused: true });
    expect(asked).not.toHaveBeenCalled();
    const tried = later(121);
    expect(await instantPauseNow(tried, adapter)).toMatchObject({ paused: true });
    expect(await getInstantPause()).toMatchObject({ retryAt: new Date(tried.getTime() + 30 * MINUTE).toISOString() });
    listing = 'as_listed';
    expect(await instantPauseNow(later(152), adapter)).toMatchObject({ paused: false });
  });

  it('waits longer each time too many runs fail again, but not for an empty provider balance', async () => {
    const { adapter } = prices(() => 'as_listed');
    await pauseInstant('failure_rate');
    expect(await instantPauseNow(later(31), adapter)).toMatchObject({ paused: false, strikes: 1 });
    await pauseInstant('failure_rate');
    expect(await instantPauseNow(later(59), adapter)).toMatchObject({ paused: true, strikes: 2 });
    expect(await instantPauseNow(later(61), adapter)).toMatchObject({ paused: false });
    await pauseInstant('provider_empty');
    expect(await instantPauseNow(later(31), adapter)).toMatchObject({ paused: false, strikes: 2 });
  });

  it('counts a late over-price run that lands during a failure stop as the same trouble', async () => {
    const sent = new Date();
    await pauseInstant('failure_rate');
    await pauseInstant('price_over_top', null, undefined, undefined, sent);
    expect(await getInstantPause()).toMatchObject({ reason: 'price_over_top', strikes: 1 });
  });

  it('never waits more than a day', async () => {
    await prisma.appSetting.create({ data: { key: 'instant-state', value: { paused: false, strikes: 20, struckAt: new Date().toISOString() } } });
    await pauseInstant('price_over_top');
    const { adapter } = prices(() => 'as_listed');
    expect(await instantPauseNow(later(24 * 60 - 1), adapter)).toMatchObject({ paused: true });
    expect(await instantPauseNow(later(24 * 60 + 1), adapter)).toMatchObject({ paused: false });
  });

  it('counts a late charge from a run sent before it came back as the same stop', async () => {
    const sent = new Date();
    await pauseInstant('price_over_top', null, undefined, undefined, sent);
    const { adapter } = prices(() => 'as_listed');
    expect(await instantPauseNow(later(31), adapter)).toMatchObject({ paused: false, strikes: 1 });
    await pauseInstant('price_over_top', null, undefined, undefined, sent);
    expect(await getInstantPause()).toMatchObject({ paused: true, strikes: 1 });
    expect(await instantPauseNow(later(62), adapter)).toMatchObject({ paused: false, strikes: 1 });
    await pauseInstant('price_over_top', null, undefined, undefined, later(63));
    expect(await getInstantPause()).toMatchObject({ strikes: 2 });
  });

  it('stays stopped after a price fault while there is no price list to read', async () => {
    await pauseInstant('price_drift');
    expect(await instantPauseNow(later(31), null)).toMatchObject({ paused: true, reason: 'price_drift' });
  });

  it('lets one of several asks that arrive together make the try', async () => {
    await pauseInstant('price_drift');
    const { adapter, asked } = prices(() => 'higher');
    const at = later(31);
    await Promise.all([instantPauseNow(at, adapter), instantPauseNow(at, adapter), instantPauseNow(at, adapter)]);
    expect(asked.mock.calls.length).toBe(instantListedPrices().length);
  });

  it('takes a price fault over a stop already made for something else, so it cannot come back past it', async () => {
    await pauseInstant('failure_rate');
    await pauseInstant('price_over_top');
    expect(await getInstantPause()).toMatchObject({ paused: true, reason: 'price_over_top' });
    // ...and nothing else takes a price fault's place
    await pauseInstant('provider_empty');
    expect(await getInstantPause()).toMatchObject({ reason: 'price_over_top' });
  });

  it('does not lift a stop that landed after the one it looked at', async () => {
    const first = await pauseInstant('failure_rate');
    await pauseInstant('price_drift');
    expect(await resumeInstant(null, first)).toMatchObject({ paused: true, reason: 'price_drift' });
  });

  it('keeps a stop made by hand, before the buttons were removed, until it is started again: no wait and no fault lifts it', async () => {
    await prisma.appSetting.create({ data: { key: 'instant-state', value: { paused: true, reason: 'manual', at: new Date().toISOString() } } });
    await pauseInstant('price_drift');
    expect(await instantPauseNow(later(100_000), prices(() => 'as_listed').adapter)).toMatchObject({ paused: true, reason: 'manual' });
    expect((await resumeInstant('boss')).paused).toBe(false);
    expect((await getInstantPause()).paused).toBe(false);
  });

  it.each(['failure_rate', 'provider_empty'])('an explicit restart after %s does not sit out the wait, and resets the failure window', async (reason) => {
    const { adapter, asked } = prices(() => 'as_listed');
    const stopped = await pauseInstant(reason);
    expect(await getInstantPause()).toMatchObject(stopped);
    const after = await restartInstant('admin', stopped, adapter);
    expect(after).toMatchObject({ paused: false, resumedAt: expect.any(String) });
    expect(asked).not.toHaveBeenCalled();
    expect(await prisma.appSetting.findUnique({ where: { key: 'instant-state' } })).toMatchObject({ updatedById: 'admin' });
  });

  it.each(['price_drift', 'price_over_top', 'manual'])('after %s the full price list must check out before a restart', async (reason) => {
    const stopped = await pauseInstant(reason);
    let listing: Listing = 'higher';
    const { adapter, asked } = prices(() => listing);
    expect(await restartInstant('admin', stopped, adapter)).toMatchObject(stopped);
    expect(asked).toHaveBeenCalledTimes(instantListedPrices().length);
    listing = 'unreadable';
    expect(await restartInstant('admin', stopped, adapter)).toMatchObject(stopped);
    listing = 'gone';
    expect(await restartInstant('admin', stopped, adapter)).toMatchObject(stopped);
    expect(await restartInstant('admin', stopped, null)).toMatchObject(stopped);
    expect(await getInstantPause()).toMatchObject(stopped);
    listing = 'as_listed';
    expect(await restartInstant('admin', stopped, adapter)).toMatchObject({ paused: false });
  });

  it('a stale restart does not lift another stop, even with the same reason', async () => {
    const old = await pauseInstant('price_drift');
    const next = { ...old, at: new Date(Date.now() + 60_000).toISOString() };
    await prisma.appSetting.update({ where: { key: 'instant-state' }, data: { value: next } });
    expect(await restartInstant('admin', old, prices(() => 'as_listed').adapter)).toMatchObject(next);
    expect(await getInstantPause()).toMatchObject(next);
  });

  it('concurrent restarts lift one stop once without moving the failure window twice', async () => {
    const stopped = await pauseInstant('failure_rate');
    const results = await Promise.all(['first', 'second', 'third'].map((by) => restartInstant(by, stopped, null)));
    expect(results.every((result) => !result.paused)).toBe(true);
    expect(new Set(results.map((result) => result.resumedAt)).size).toBe(1);
    const row = await prisma.appSetting.findUniqueOrThrow({ where: { key: 'instant-state' } });
    expect(await resumeInstant('later', stopped)).toEqual(results[0]);
    expect(await prisma.appSetting.findUnique({ where: { key: 'instant-state' } })).toEqual(row);
  });

  it('an unreadable state is never permission to restart', async () => {
    const pause = { paused: true, reason: 'unreadable', at: null };
    expect(await restartInstant('admin', pause, null)).toEqual(pause);
    expect(await prisma.appSetting.findUnique({ where: { key: 'instant-state' } })).toBeNull();
  });
});

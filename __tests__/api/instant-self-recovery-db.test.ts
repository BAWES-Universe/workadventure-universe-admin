/**
 * Instant restarts only at a super admin's request. A price stop stays in place until the prices check out.
 * Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database.
 */
import { prisma } from '@/lib/db';
import type { ReadyMadeAdapter } from '@/lib/app-adapter/types';
import { restartInstant } from '@/lib/instant/recover';
import { getInstantLimits, getInstantPause, pauseInstant, resumeInstant, saveInstantLimits } from '@/lib/instant/state';
import { INSTANT_LIMITS_RECOMMENDED, instantListedPrices } from '@/lib/instant/values';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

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

const clean = () => prisma.appSetting.deleteMany({ where: { key: { in: ['instant-limits', 'instant-state'] } } });

run('Instant stays stopped until an explicit restart', () => {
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

  it('keeps the existing waits, saved failure window and limits through repeated stops', async () => {
    const before = await getInstantLimits();
    expect(INSTANT_LIMITS_RECOMMENDED).toEqual({ sentWaitMinutes: 5, unclearWaitMinutes: 30, unreachableWaitMinutes: 1_440, chargeWaitMinutes: 60, pauseWindowMinutes: 60 });
    for (const reason of ['failure_rate', 'failure_rate', 'provider_empty']) {
      const stopped = await pauseInstant(reason);
      await restartInstant('admin', stopped, null);
      expect(await getInstantLimits()).toEqual(before);
    }
    expect(before.pauseWindowMinutes).toBe(30);
  });

  it.each(['failure_rate', 'provider_empty'])('only an explicit restart after %s resets the failure window', async (reason) => {
    const { adapter, asked } = prices(() => 'as_listed');
    const stopped = await pauseInstant(reason);
    expect(await getInstantPause()).toEqual(stopped);
    const after = await restartInstant('admin', stopped, adapter);
    expect(after).toMatchObject({ paused: false, resumedAt: expect.any(String) });
    expect(asked).not.toHaveBeenCalled();
    expect(await prisma.appSetting.findUnique({ where: { key: 'instant-state' } })).toMatchObject({ updatedById: 'admin' });
  });

  it.each(['price_drift', 'price_over_top', 'manual'])('after %s the full price list must check out before a restart', async (reason) => {
    const stopped = await pauseInstant(reason);
    let listing: Listing = 'higher';
    const { adapter, asked } = prices(() => listing);
    expect(await restartInstant('admin', stopped, adapter)).toEqual(stopped);
    expect(asked).toHaveBeenCalledTimes(instantListedPrices().length);
    listing = 'unreadable';
    expect(await restartInstant('admin', stopped, adapter)).toEqual(stopped);
    listing = 'gone';
    expect(await restartInstant('admin', stopped, adapter)).toEqual(stopped);
    expect(await restartInstant('admin', stopped, null)).toEqual(stopped);
    expect(await getInstantPause()).toEqual(stopped);
    listing = 'as_listed';
    expect(await restartInstant('admin', stopped, adapter)).toMatchObject({ paused: false });
  });

  it('a single dropped tool does not block restarting with the remaining checked prices', async () => {
    const { adapter } = prices(() => 'one_gone');
    expect(await restartInstant('admin', await pauseInstant('price_drift'), adapter)).toMatchObject({ paused: false });
  });

  it.each(['manual', 'failure_rate', 'provider_empty', 'price_over_top'])('the first stop (%s) stands through later faults', async (reason) => {
    const stopped = await pauseInstant(reason);
    expect(await pauseInstant('price_drift')).toEqual(stopped);
    expect(await pauseInstant('price_over_top')).toEqual(stopped);
    expect(await pauseInstant('failure_rate')).toEqual(stopped);
    expect(await getInstantPause()).toEqual(stopped);
  });

  it('a stale restart does not lift another stop, even with the same reason', async () => {
    const old = await pauseInstant('price_drift');
    const next = { ...old, at: new Date(Date.now() + 60_000).toISOString() };
    await prisma.appSetting.update({ where: { key: 'instant-state' }, data: { value: next } });
    expect(await restartInstant('admin', old, prices(() => 'as_listed').adapter)).toEqual(next);
    expect(await getInstantPause()).toEqual(next);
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

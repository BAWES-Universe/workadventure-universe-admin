/**
 * The per-room lock that keeps two requests from creating the same room overlay at once (Orbit #1109 / PR #1116),
 * against a real database, because only the database can show that the lock really holds. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/lib/wam-create-lock-db.test.ts
 */
import { prisma } from '@/lib/db';
import { withWamCreateLock } from '@/lib/map-storage';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

run('withWamCreateLock (real database)', () => {
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('handles the same room one request at a time', async () => {
    const events: string[] = [];
    const work = (name: string) => withWamCreateLock('play.example.test/acme/main/lounge/map.wam', async () => {
      events.push(`${name} start`);
      await pause(150);
      events.push(`${name} end`);
    });
    await Promise.all([work('a'), work('b'), work('c')]);
    // Never two inside at once: every start is followed by its own end before the next start.
    expect(events.filter((_, i) => i % 2 === 0).every((e) => e.endsWith('start'))).toBe(true);
    for (let i = 0; i < events.length; i += 2) {
      expect(events[i + 1]).toBe(events[i].replace('start', 'end'));
    }
  });

  it('lets different rooms work at the same time', async () => {
    const events: string[] = [];
    const work = (path: string) => withWamCreateLock(path, async () => {
      events.push(`${path} start`);
      await pause(200);
      events.push(`${path} end`);
    });
    await Promise.all([work('play.example.test/acme/main/one/map.wam'), work('play.example.test/acme/main/two/map.wam')]);
    // Both started before either ended.
    expect(events.slice(0, 2).every((e) => e.endsWith('start'))).toBe(true);
  });

  it('lets the next request in when the work throws', async () => {
    const path = 'play.example.test/acme/main/broken/map.wam';
    await expect(withWamCreateLock(path, async () => {
      await pause(50);
      throw new Error('storage fell over');
    })).rejects.toThrow('storage fell over');
    await expect(withWamCreateLock(path, async () => 'next one ran')).resolves.toBe('next one ran');
  });

  it('a request that waits for a busy room gives up instead of waiting for ever', async () => {
    const path = 'play.example.test/acme/main/busy/map.wam';
    let release!: () => void;
    const holder = withWamCreateLock(path, () => new Promise<void>((resolve) => (release = resolve)));
    await pause(100);
    // The wait is capped; a short cap is passed here so the test does not take ten seconds.
    const started = Date.now();
    await expect(withWamCreateLock(path, async () => 'never runs', { waitMs: 300 })).rejects.toBeDefined();
    expect(Date.now() - started).toBeLessThan(3000);
    release();
    await holder;
  });
});

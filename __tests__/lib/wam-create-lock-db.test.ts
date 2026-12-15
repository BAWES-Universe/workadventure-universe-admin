/**
 * The per-room lock that keeps two requests from creating the same room overlay at once (Orbit #1109 / PR #1116),
 * against a real database, because only the database can show that the lock really holds. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/lib/wam-create-lock-db.test.ts
 */
import { prisma } from '@/lib/db';
import { withWamCreateLock, WAM_ROOM_BUSY } from '@/lib/map-storage';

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

  it('a busy room is answered "busy" after a few quick tries, and the work never runs', async () => {
    const path = 'play.example.test/acme/main/busy/map.wam';
    let release!: () => void;
    const holder = withWamCreateLock(path, () => new Promise<void>((resolve) => (release = resolve)));
    await pause(100);
    const started = Date.now();
    let ran = false;
    const answer = await withWamCreateLock(path, async () => { ran = true; return 'never'; }, { attempts: 3, pauseMs: 50 });
    expect(answer).toBe(WAM_ROOM_BUSY);
    expect(ran).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
    release();
    await holder;
  });

  it('many requests for one busy room do not use up the database connections (Opus M1 on #1116)', async () => {
    const path = 'play.example.test/acme/main/crowded/map.wam';
    let release!: () => void;
    const holder = withWamCreateLock(path, () => new Promise<void>((resolve) => (release = resolve)));
    await pause(100);
    // Twice the size of the connection pool, all at the same busy room, each trying once.
    const crowd = Array.from({ length: 25 }, () => withWamCreateLock(path, async () => 'never', { attempts: 1 }));
    const started = Date.now();
    await prisma.$queryRaw`SELECT 1`; // an unrelated query must not have to wait for the crowd
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await Promise.all(crowd)).toEqual(Array(25).fill(WAM_ROOM_BUSY));
    release();
    await holder;
  });
});

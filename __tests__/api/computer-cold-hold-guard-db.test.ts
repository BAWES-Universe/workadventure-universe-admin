/**
 * A held cold copy cannot be taken for deletion by an OLDER Orbit's clean-up (CodeRabbit architecture finding 6 on #1104): the database refuses it
 * (migration 20261216120000_cold_hold_guard). Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { coldHoldKey, holdArchives, pruneArchives, releaseHeld, deleteAllArchives, setArchiveStoreForTests } from '@/lib/computer-archives';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const objects = new Set<string>();
const bots: string[] = [];

/** What Orbit 0.5.7's pruneArchives does to take a copy for deletion, word for word (lib/computer-archives.ts at afe7522f, line 252). */
const oldTake = (id: string, state: string) =>
  prisma.$executeRaw`UPDATE computer_archives SET state = 'superseded', deletion_since = COALESCE(deletion_since, ${new Date()}) WHERE id = ${id} AND state = ${state}`;

async function brickWithCopies(n: number) {
  const botId = `hold-guard-${randomUUID()}`;
  bots.push(botId);
  const ids: string[] = [];
  for (let generation = 1; generation <= n; generation++) {
    const id = randomUUID();
    const objectKey = `computer-cold/${botId}/${generation}.${id}.ubc`;
    await prisma.computerArchive.create({ data: { id, botId, generation, state: 'verified', objectKey, sha256: 'a'.repeat(64), verifiedAt: new Date() } });
    objects.add(objectKey);
    ids.push(id);
  }
  return { botId, ids };
}

run('a held cold copy against an older clean-up', () => {
  beforeAll(() =>
    setArchiveStoreForTests({
      put: async () => {
        throw new Error('not used');
      },
      open: async () => {
        throw new Error('not used');
      },
      remove: async (keys) => keys.forEach((key) => objects.delete(key)),
      list: async () => [],
    }),
  );
  afterAll(async () => {
    setArchiveStoreForTests(null);
    await prisma.computerArchive.deleteMany({ where: { botId: { in: bots } } });
    await prisma.appSetting.deleteMany({ where: { key: { in: bots.map(coldHoldKey) } } });
  });

  it('the trigger is the one the old take meets: before an update of state on the archives table, for each row, only for the step to superseded, by the guard function', async () => {
    const [{ def }] = await prisma.$queryRaw<Array<{ def: string }>>`SELECT pg_get_triggerdef(t.oid) AS def FROM pg_trigger t WHERE t.tgname = 'computer_archives_keep_held' AND t.tgrelid = 'computer_archives'::regclass AND NOT t.tgisinternal`;
    expect(def).toContain('BEFORE UPDATE OF state ON public.computer_archives');
    expect(def).toContain('FOR EACH ROW');
    expect(def).toContain("new.state)::text = 'superseded'::text");
    expect(def).toContain("old.state)::text IS DISTINCT FROM 'superseded'::text");
    expect(def).toContain('EXECUTE FUNCTION computer_archives_keep_held()');
    // Only one such trigger, and it is enabled
    const rows = await prisma.$queryRaw<Array<{ enabled: string }>>`SELECT tgenabled::text AS enabled FROM pg_trigger WHERE tgname = 'computer_archives_keep_held' AND NOT tgisinternal`;
    expect(rows).toEqual([{ enabled: 'O' }]);
  });

  it('the old take answers 0 rows for a held copy and changes nothing, without an error; a copy that is not held is taken as before', async () => {
    const {
      botId,
      ids: [older, newer],
    } = await brickWithCopies(2);
    await holdArchives(botId, [newer]);
    expect(await oldTake(newer, 'verified')).toBe(0);
    expect((await prisma.computerArchive.findUnique({ where: { id: newer } }))?.state).toBe('verified');
    expect(await oldTake(older, 'verified')).toBe(1);
  });

  it('a hold being written at this moment makes the old take give up at once (it never waits on the hold lock)', async () => {
    const {
      botId,
      ids: [free],
    } = await brickWithCopies(1);
    let release!: () => void;
    let holdingLock!: () => void;
    const locked = new Promise<void>((resolve) => (holdingLock = resolve));
    const holding = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${coldHoldKey(botId)}, 0))`;
      holdingLock();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await locked;
    const started = Date.now();
    expect(await oldTake(free, 'verified')).toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
    release();
    await holding;
    expect(await oldTake(free, 'verified')).toBe(1);
  });

  it('0.5.8 still lets go and deletes as before: a released copy is pruned, and a purge deletes every copy and the hold', async () => {
    const {
      botId,
      ids: [, newer],
    } = await brickWithCopies(2);
    await holdArchives(botId, [newer]);
    await releaseHeld(botId, newer);
    await pruneArchives(botId, null, new Date(), 0);
    expect(await prisma.computerArchive.count({ where: { botId } })).toBe(0);
    const again = await brickWithCopies(2);
    await holdArchives(again.botId, [again.ids[1]]);
    await deleteAllArchives(again.botId);
    expect(await prisma.computerArchive.count({ where: { botId: again.botId } })).toBe(0);
    expect(await prisma.appSetting.findUnique({ where: { key: coldHoldKey(again.botId) } })).toBeNull();
  });
});

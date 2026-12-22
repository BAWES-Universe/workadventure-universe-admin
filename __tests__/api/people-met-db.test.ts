/**
 * @jest-environment node
 */
/**
 * "People you've met" against a real database: a block and a bubble recorded at the same moment never leave the meeting
 * behind, the block and the deletion happen together, and old meetings are swept. Runs only with ROLES_DB_TEST=yes and a
 * DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/people-met-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { applyFriendAction, findAccount } from '@/lib/friends';
import { recordMet } from '@/lib/friends-discover';
import { MET_KEEP_DAYS, forgetOldMet, lockPair } from '@/lib/people-met';

jest.mock('@/lib/push-messages', () => ({ notifyFriendRequest: jest.fn(), notifyFriendAccepted: jest.fn() }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const HALL = `https://play.test/@/met-${tag}/hub/hall`;
const ids: Record<string, string> = {};
const uuids: Record<string, string> = {};

const pair = () => {
  const [user1Id, user2Id] = [ids.a, ids.b].sort();
  return { user1Id, user2Id };
};
const meetings = () => prisma.personMet.count({ where: pair() });
const account = async (who: string) => (await findAccount(uuids[who]))!;

run('people met against a real database', () => {
  beforeAll(async () => {
    for (const who of ['a', 'b']) {
      uuids[who] = `met-${who}-${tag}`;
      ids[who] = (await prisma.user.create({ data: { uuid: uuids[who], email: `${uuids[who]}@example.test`, name: who } })).id;
    }
  });

  beforeEach(async () => {
    await prisma.friendship.deleteMany({ where: pair() });
    await prisma.personMet.deleteMany({ where: pair() });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
    await prisma.$disconnect();
  });

  it('a bubble recorded while a block is being made waits for it, and keeps nothing', async () => {
    let recording: Promise<number> | undefined;
    let settled = false;
    await prisma.$transaction(async (tx) => {
      await lockPair(tx, ids.a, ids.b);
      await tx.friendship.create({ data: { ...pair(), status: 'blocked', requestedById: ids.b } });
      recording = recordMet(uuids.a, [uuids.b], HALL).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
    });
    await expect(recording).resolves.toBe(0);
    expect(await meetings()).toBe(0);
  });

  it('never leaves a meeting behind a block, whichever comes first', async () => {
    for (let round = 0; round < 10; round++) {
      await prisma.friendship.deleteMany({ where: pair() });
      await Promise.all([
        recordMet(uuids.a, [uuids.b], HALL),
        account('b').then(async (b) => applyFriendAction(b, await account('a'), 'block')),
      ]);
      expect(await meetings()).toBe(0);
    }
  });

  it('does not save a block whose meeting could not be deleted', async () => {
    await recordMet(uuids.a, [uuids.b], HALL);
    // The delete fails for this pair only.
    await prisma.$executeRawUnsafe(`CREATE FUNCTION met_no_delete_${tag}() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''no''; END'`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER met_no_delete BEFORE DELETE ON "people_met" FOR EACH ROW WHEN (OLD."user1_id" = '${pair().user1Id}') EXECUTE FUNCTION met_no_delete_${tag}()`);
    try {
      await expect(applyFriendAction(await account('a'), await account('b'), 'block')).rejects.toThrow();
      expect(await prisma.friendship.count({ where: pair() })).toBe(0);
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER met_no_delete ON "people_met"');
      await prisma.$executeRawUnsafe(`DROP FUNCTION met_no_delete_${tag}()`);
    }
    await expect(applyFriendAction(await account('a'), await account('b'), 'block')).resolves.toBe('blocked_by_me');
    expect(await meetings()).toBe(0);
  });

  it('sweeps meetings past their time and no others', async () => {
    await recordMet(uuids.a, [uuids.b], HALL);
    await forgetOldMet();
    expect(await meetings()).toBe(1);
    await prisma.personMet.updateMany({ where: pair(), data: { metAt: new Date(Date.now() - (MET_KEEP_DAYS + 1) * 24 * 60 * 60 * 1000) } });
    await forgetOldMet();
    expect(await meetings()).toBe(0);
  });
});

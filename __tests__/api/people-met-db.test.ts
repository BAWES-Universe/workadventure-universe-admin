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
const blocksBetween = () => ({ blockerId: { in: [ids.a, ids.b] }, blockedId: { in: [ids.a, ids.b] } });
/** The People list Block kept beside the pair's row: the second person's, when both blocked. */
const besideRow = async () => (await prisma.playerBlock.findMany({ where: blocksBetween() })).map((row) => [row.blockerId, row.kind]);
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
    await prisma.playerBlock.deleteMany({ where: blocksBetween() });
    await prisma.playerBlockLift.deleteMany({ where: blocksBetween() });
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

  it('never leaves a meeting behind the everyday Block, whichever comes first', async () => {
    for (let round = 0; round < 10; round++) {
      await prisma.playerBlock.deleteMany({ where: blocksBetween() });
      await Promise.all([
        recordMet(uuids.a, [uuids.b], HALL),
        account('b').then(async (b) => applyFriendAction(b, await account('a'), 'block_requests')),
      ]);
      expect(await meetings()).toBe(0);
    }
    // Nor is one recorded while it stands, from either side
    await expect(recordMet(uuids.a, [uuids.b], HALL)).resolves.toBe(0);
    await expect(recordMet(uuids.b, [uuids.a], HALL)).resolves.toBe(0);
    await applyFriendAction(await account('b'), await account('a'), 'unblock_requests', null, { seen: new Date(Date.now() + 1000) });
    await expect(recordMet(uuids.a, [uuids.b], HALL)).resolves.toBe(1);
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

  /** Starts `work` while the pair is held, changes the rows from another connection, then lets go. */
  async function whileHeld<T>(work: () => Promise<T>, change: () => Promise<unknown>): Promise<T> {
    let running: Promise<T> | undefined;
    await prisma.$transaction(async (tx) => {
      await lockPair(tx, ids.a, ids.b);
      running = work();
      running.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await change();
    });
    return running!;
  }
  const blockAs = async (who: string, other: string) => applyFriendAction(await account(who), await account(other), 'block');
  const befriend = () => prisma.friendship.create({ data: { ...pair(), status: 'accepted', requestedById: ids.a } });

  it('blocks when the other person cancels or unfriends while the block waits', async () => {
    await befriend();
    await expect(whileHeld(() => blockAs('a', 'b'), () => prisma.friendship.deleteMany({ where: pair() }))).resolves.toBe('blocked_by_me');
    expect(await prisma.friendship.findMany({ where: pair() })).toEqual([expect.objectContaining({ status: 'blocked', requestedById: ids.a })]);
  });

  it('leaves a block the other person made while this one waited, and keeps this one beside it', async () => {
    await befriend();
    const theirs = () => prisma.friendship.updateMany({ where: pair(), data: { status: 'blocked', requestedById: ids.b } });
    await expect(whileHeld(() => blockAs('a', 'b'), theirs)).resolves.toBe('blocked_by_me');
    expect(await prisma.friendship.findMany({ where: pair() })).toEqual([expect.objectContaining({ status: 'blocked', requestedById: ids.b })]);
    expect(await besideRow()).toEqual([[ids.a, 'person']]);
  });

  it('never fails when both block at once, or one blocks as the other cancels or unfriends', async () => {
    for (let round = 0; round < 10; round++) {
      await prisma.friendship.deleteMany({ where: pair() });
      await prisma.playerBlock.deleteMany({ where: blocksBetween() });
      // Each is told their own stands: the first in the pair's row, the second beside it
      expect(await Promise.all([blockAs('a', 'b'), blockAs('b', 'a')])).toEqual(['blocked_by_me', 'blocked_by_me']);
      const rows = await prisma.friendship.findMany({ where: pair() });
      expect(rows).toEqual([expect.objectContaining({ status: 'blocked' })]);
      expect(await besideRow()).toEqual([[rows[0].requestedById === ids.a ? ids.b : ids.a, 'person']]);
      await prisma.playerBlock.deleteMany({ where: blocksBetween() });

      for (const [status, action] of [['pending', 'cancel'], ['accepted', 'remove']] as const) {
        await prisma.friendship.deleteMany({ where: pair() });
        await prisma.friendship.create({ data: { ...pair(), status, requestedById: ids.b } });
        await Promise.all([blockAs('a', 'b'), applyFriendAction(await account('b'), await account('a'), action)]);
        expect(await prisma.friendship.findMany({ where: pair() })).toEqual([expect.objectContaining({ status: 'blocked', requestedById: ids.a })]);
      }
    }
  });

  it.each(['a bubble', 'a block', 'an everyday Block'])('%s recorded while an account is being deleted waits, and neither fails', async (what) => {
    const uuid = `met-gone-${what.split(' ').pop()}-${what.split(' ').length}-${tag}`;
    const gone = await prisma.user.create({ data: { uuid, email: `${uuid}@example.test`, name: 'gone' } });
    const goneAccount = (await findAccount(uuid))!;
    const me = await account('a');
    // A meeting already there: the bubble updates it, and the deletion removes it.
    await recordMet(uuids.a, [uuid], HALL);
    let running: Promise<unknown> | undefined;
    let settled = false;
    await prisma.$transaction(async (tx) => {
      // What a deletion does first; its meetings and friendships go after.
      await tx.$queryRaw`SELECT 1 FROM "users" WHERE "id" = ${gone.id} FOR UPDATE`;
      const action = what === 'a block' ? 'block' : 'block_requests';
      running = (what === 'a bubble' ? recordMet(uuids.a, [uuid, uuids.b], HALL) : applyFriendAction(me, goneAccount, action)).finally(() => {
        settled = true;
      });
      running.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      await tx.user.delete({ where: { id: gone.id } });
    });
    if (what === 'a bubble') await expect(running).resolves.toBe(1);
    else await expect(running).rejects.toMatchObject({ code: 'player_not_found', status: 404 });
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

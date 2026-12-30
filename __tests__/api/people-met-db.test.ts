/**
 * @jest-environment node
 */
/**
 * "People you've met" against a real database: a Block keeps the meeting and takes turns with account deletion, and old
 * meetings are swept. Runs only with ROLES_DB_TEST=yes and a
 * DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/people-met-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { applyFriendAction, findAccount } from '@/lib/friends';
import { listMet, recordMet } from '@/lib/friends-discover';
import { MET_KEEP_DAYS, forgetOldMet } from '@/lib/people-met';
import { PEOPLE_PREFERENCE_KEYS } from '@/lib/people-settings';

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

  it.each(['block', 'block_requests'] as const)('a Block and a bubble at the same moment both go through, and the meeting is kept (%s)', async (action) => {
    for (let round = 0; round < 10; round++) {
      await prisma.friendship.deleteMany({ where: pair() });
      await prisma.playerBlock.deleteMany({ where: blocksBetween() });
      await prisma.personMet.deleteMany({ where: pair() });
      const [kept] = await Promise.all([
        recordMet(uuids.a, [uuids.b], HALL),
        account('b').then(async (b) => applyFriendAction(b, await account('a'), action)),
      ]);
      expect(kept).toBe(1);
      expect(await meetings()).toBe(1);
    }
  });

  it.each(['block', 'block_requests'] as const)('keeps what the request rule needs across a Block (%s)', async (action) => {
    await prisma.userPreference.create({ data: { userId: ids.b, key: PEOPLE_PREFERENCE_KEYS.friendRequestsFrom, value: 'shared_world' } });
    try {
      // Met before the Block, and again while it stands
      await recordMet(uuids.a, [uuids.b], HALL);
      await applyFriendAction(await account('b'), await account('a'), action);
      expect(await meetings()).toBe(1);
      await expect(recordMet(uuids.a, [uuids.b], `${HALL}-2`)).resolves.toBe(1);
      expect(await prisma.personMet.findMany({ where: pair() })).toEqual([expect.objectContaining({ playUri: `${HALL}-2` })]);
      await expect(applyFriendAction(await account('a'), await account('b'), 'request')).resolves.toBe('request_sent');
      expect((await listMet(await account('b'))).map((person) => person.uuid)).toEqual([]);
      expect((await listMet(await account('a'))).map((person) => person.uuid)).toEqual(action === 'block' ? [] : [uuids.b]);
    } finally {
      await prisma.userPreference.deleteMany({ where: { userId: ids.b } });
      await prisma.heldFriendRequest.deleteMany({ where: { fromId: ids.a } });
    }
  });

  /** Starts `work` while the pair is held, changes the rows from another connection, then lets go. */
  async function whileHeld<T>(work: () => Promise<T>, change: () => Promise<unknown>): Promise<T> {
    let running: Promise<T> | undefined;
    await prisma.$transaction(async (tx) => {
      // The turn every change to the pair takes (lib/friends.ts)
      const { user1Id, user2Id } = pair();
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`friends:${user1Id}:${user2Id}`}, 0))`;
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

  it('a report that waited its turn leaves a newer meeting alone', async () => {
    const third = await prisma.user.create({ data: { uuid: `met-c-${tag}`, email: `met-c-${tag}@example.test`, name: 'c' } });
    // Pairs are taken in the other person's id order, so holding the first leaves the second free.
    const [first, second] = [ids.b, third.id].sort();
    const uuidOf = (id: string) => (id === ids.b ? uuids.b : third.uuid);
    const meetingWith = (id: string) => {
      const [user1Id, user2Id] = [ids.a, id].sort();
      return prisma.personMet.findUnique({ where: { user1Id_user2Id: { user1Id, user2Id } } });
    };
    try {
      let older: Promise<number> | undefined;
      await prisma.$transaction(async (tx) => {
        const [user1Id, user2Id] = [ids.a, first].sort();
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`people-met:${user1Id}:${user2Id}`}, 0))`;
        older = recordMet(uuids.a, [uuidOf(first), uuidOf(second)], `${HALL}-older`);
        older.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 300));
        await expect(recordMet(uuids.a, [uuidOf(second)], `${HALL}-newer`)).resolves.toBe(1);
      });
      await expect(older!).resolves.toBe(2);
      expect((await meetingWith(second))?.playUri).toBe(`${HALL}-newer`);
      expect((await meetingWith(first))?.playUri).toBe(`${HALL}-older`);
    } finally {
      await prisma.user.delete({ where: { id: third.id } });
    }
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

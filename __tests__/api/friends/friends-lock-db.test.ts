/**
 * Two people changing how they stand at the same moment, against a real database: a cancelled request never makes a
 * friendship, and a Block never leaves a request in front of its maker. Runs only with ROLES_DB_TEST=yes and a
 * DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/friends/friends-lock-db.test.ts
 */
import { randomUUID } from 'node:crypto';

jest.mock('@/lib/push-messages', () => ({ notifyFriendRequest: jest.fn(), notifyFriendAccepted: jest.fn() }));

import { prisma } from '@/lib/db';
import { applyFriendAction, orderedPair, type Account } from '@/lib/friends';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const people: string[] = [];

async function person(): Promise<Account> {
  const tag = randomUUID().slice(0, 8);
  const user = await prisma.user.create({ data: { uuid: `lock-${tag}`, email: `lock-${tag}@example.test`, name: tag } });
  people.push(user.id);
  return { id: user.id, uuid: user.uuid, name: user.name, matrixChatId: null };
}

const rowOf = (a: Account, b: Account) => prisma.friendship.findUnique({ where: { user1Id_user2Id: orderedPair(a.id, b.id) } });
const heldBetween = (a: Account, b: Account) => prisma.heldFriendRequest.count({ where: { OR: [{ fromId: a.id, toId: b.id }, { fromId: b.id, toId: a.id }] } });

/** Both at once, the first to start alternating. */
async function together<A, B>(round: number, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  if (round % 2 === 0) return Promise.all([first(), second()]);
  const [b, a] = await Promise.all([second(), first()]);
  return [a, b];
}

run('friend changes at the same moment', () => {
  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('a cancelled held request never makes a friendship', async () => {
    for (let round = 0; round < 20; round++) {
      const [a, b] = [await person(), await person()];
      await applyFriendAction(a, b, 'block_requests', undefined, { device: 'tab', seq: 1 });
      await applyFriendAction(b, a, 'request');
      await applyFriendAction(a, b, 'unblock_requests', undefined, { device: 'tab', seq: 2 });
      const [cancelled] = await together(round, () => applyFriendAction(b, a, 'cancel'), () => applyFriendAction(a, b, 'request'));
      if (cancelled === 'none') expect((await rowOf(a, b))?.status).toBe('pending');
      expect(await heldBetween(a, b)).toBe(0);
    }
  }, 60_000);

  it('a request cancelled while it is being blocked is kept nowhere', async () => {
    for (let round = 0; round < 20; round++) {
      const [a, b] = [await person(), await person()];
      await applyFriendAction(b, a, 'request');
      await together(round, () => applyFriendAction(b, a, 'cancel'), () => applyFriendAction(a, b, 'block_requests'));
      expect(await heldBetween(a, b)).toBe(0);
      expect(await rowOf(a, b)).toBeNull();
    }
  }, 60_000);

  it('the everyday Block chosen last is the one that stands, in whatever order the two arrive', async () => {
    for (let round = 0; round < 20; round++) {
      const [a, b] = [await person(), await person()];
      const older = new Date(Date.now() - 120_000);
      const newer = new Date(Date.now() - 60_000);
      const [block, unblock] = round % 4 < 2 ? [newer, older] : [older, newer];
      await together(
        round,
        () => applyFriendAction(a, b, 'block_requests', block, { device: 'tab', seq: block.getTime() }).catch((error) => error.code),
        () => applyFriendAction(a, b, 'unblock_requests', unblock, { device: 'tab', seq: unblock.getTime() }).catch((error) => error.code),
      );
      const rows = await prisma.playerBlock.findMany({ where: { blockerId: a.id, blockedId: b.id }, select: { kind: true, createdAt: true } });
      expect(rows).toEqual([block > unblock ? { kind: 'requests', createdAt: block } : { kind: 'requests_lifted', createdAt: unblock }]);
    }
  }, 60_000);

  it('a Block from another browser stays through an unblock that had not seen it, in whatever order the two arrive', async () => {
    for (let round = 0; round < 20; round++) {
      const [a, b] = [await person(), await person()];
      const seen = new Date(Date.now() - 1000);
      await together(
        round,
        () => applyFriendAction(a, b, 'block_requests', new Date(Date.now() - 500), { device: 'phone', seq: 1 }).catch((error) => error.code),
        () => applyFriendAction(a, b, 'unblock_requests', new Date(), { device: 'tab', seq: 2, seen }).catch((error) => error.code),
      );
      const rows = await prisma.playerBlock.findMany({ where: { blockerId: a.id, blockedId: b.id }, select: { kind: true } });
      expect(rows).toEqual([{ kind: 'requests' }]);
    }
  }, 60_000);

  it('a request sent while its receiver blocks never reaches them', async () => {
    for (let round = 0; round < 20; round++) {
      const [a, b] = [await person(), await person()];
      await together(round, () => applyFriendAction(b, a, 'request'), () => applyFriendAction(a, b, 'block_requests'));
      expect(await rowOf(a, b)).toBeNull();
      expect(await heldBetween(a, b)).toBe(1);
    }
  }, 60_000);
});

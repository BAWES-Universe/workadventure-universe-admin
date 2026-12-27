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
import { applyFriendAction, listFriends, orderedPair, requestersOf, type Account } from '@/lib/friends';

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

  it('whoever asked can be found again once the everyday Block is lifted', async () => {
    const [a, b] = [await person(), await person()];
    await applyFriendAction(b, a, 'request');
    await applyFriendAction(a, b, 'block_requests', null, { device: 'tab', seq: 1 });
    expect(await requestersOf(a)).toEqual([]);
    await applyFriendAction(a, b, 'unblock_requests', null, { device: 'tab', seq: 2 });
    expect((await requestersOf(a)).map((one) => one.uuid)).toEqual([b.uuid]);
  });

  it('a cancelled held request never makes a friendship', async () => {
    for (let round = 0; round < 20; round++) {
      const [a, b] = [await person(), await person()];
      await applyFriendAction(a, b, 'block_requests', null, { device: 'tab', seq: 1 });
      await applyFriendAction(b, a, 'request');
      await applyFriendAction(a, b, 'unblock_requests', null, { device: 'tab', seq: 2 });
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
        () => applyFriendAction(a, b, 'block_requests', null, { chosenAt: block, device: 'tab', seq: block.getTime() }).catch((error) => error.code),
        () => applyFriendAction(a, b, 'unblock_requests', null, { chosenAt: unblock, device: 'tab', seq: unblock.getTime() }).catch((error) => error.code),
      );
      const where = { blockerId: a.id, blockedId: b.id };
      const stored = await prisma.playerBlock.findMany({ where, select: { createdAt: true } });
      const lifted = await prisma.playerBlockLift.findMany({ where, select: { createdAt: true } });
      expect([stored, lifted]).toEqual(block > unblock ? [[{ createdAt: block }], []] : [[], [{ createdAt: unblock }]]);
    }
  }, 60_000);

  it('a Block from another browser stays through an unblock that had not seen it, in whatever order the two arrive', async () => {
    for (let round = 0; round < 20; round++) {
      const [a, b] = [await person(), await person()];
      const seen = new Date(Date.now() - 1000);
      await together(
        round,
        () => applyFriendAction(a, b, 'block_requests', null, { chosenAt: new Date(Date.now() - 500), device: 'phone', seq: 1 }).catch((error) => error.code),
        () => applyFriendAction(a, b, 'unblock_requests', null, { chosenAt: new Date(), device: 'tab', seq: 2, seen }).catch((error) => error.code),
      );
      const rows = await prisma.playerBlock.findMany({ where: { blockerId: a.id, blockedId: b.id }, select: { kind: true } });
      expect(rows).toEqual([{ kind: 'requests' }]);
    }
  }, 60_000);

  describe('an everyday choice that is late, or heard twice', () => {
    const HOUR = 60 * 60 * 1000;
    // A lift is kept apart from the Blocks: an older Orbit counts every row of `player_blocks` as one
    const standing = async (a: Account, b: Account) => {
      const where = { blockerId: a.id, blockedId: b.id };
      const blocks = (await prisma.playerBlock.findMany({ where, select: { kind: true } })).map((row) => row.kind);
      return [...blocks, ...(await prisma.playerBlockLift.findMany({ where })).map(() => 'lifted')];
    };
    const choose = (a: Account, b: Account, kind: 'block_requests' | 'unblock_requests', at?: number, from?: Parameters<typeof applyFriendAction>[4]) =>
      applyFriendAction(a, b, kind, null, { ...from, ...(at === undefined ? {} : { chosenAt: new Date(at) }) }).then(() => 'taken', (error) => error.code as string);
    const look = async (a: Account) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return new Date((await listFriends(a)).readAt);
    };

    it.each([10, 210, 400, 30_000])('a Block sent again %i ms slower does not come back once another browser lifted it', async (slower) => {
      const [a, b] = [await person(), await person()];
      const at = Date.now() - 1;
      expect(await choose(a, b, 'block_requests', at, { device: 'phone', seq: 1 })).toBe('taken');
      expect(await choose(a, b, 'unblock_requests', undefined, { device: 'tab', seq: 1, seen: await look(a) })).toBe('taken');
      // Its answer was lost. The age it says is turned into a time when it arrives, so the road makes it later
      expect(await choose(a, b, 'block_requests', at + slower, { device: 'phone', seq: 1 })).toBe('superseded');
      expect(await standing(a, b)).toEqual(['lifted']);
      // A new one does
      expect(await choose(a, b, 'block_requests', undefined, { device: 'phone', seq: 2 })).toBe('taken');
      expect(await standing(a, b)).toEqual(['requests']);
    });

    it('keeps the count of the browser that made the Block, however many others count higher', async () => {
      const [a, b] = [await person(), await person()];
      const seen = await look(a);
      await choose(a, b, 'block_requests', undefined, { device: 'phone', seq: 5 });
      const others = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`browser-${i}`, 1000]));
      await prisma.playerBlock.updateMany({ where: { blockerId: a.id, blockedId: b.id }, data: { counts: { ...others, phone: 5 } } });
      expect(await choose(a, b, 'block_requests', undefined, { device: 'phone', seq: 6 })).toBe('taken');
      // An unblock this browser made before that Block, arriving late
      expect(await choose(a, b, 'unblock_requests', undefined, { device: 'phone', seq: 4, seen })).toBe('superseded');
      expect(await standing(a, b)).toEqual(['requests']);
    });

    it('knows this browser’s own count also where a Block of an older Orbit stands beside a lift and both name many', async () => {
      const [a, b] = [await person(), await person()];
      const pair = { blockerId: a.id, blockedId: b.id };
      const many = (name: string) => Object.fromEntries(Array.from({ length: 99 }, (_, i) => [`${name}-${i}`, 1000]));
      await prisma.playerBlockLift.create({ data: { ...pair, device: null, counts: { ...many('lift'), phone: 5 } } });
      await prisma.playerBlock.create({ data: { ...pair, kind: 'requests', device: null, counts: many('block') } });
      const seen = await look(a);
      // Heard before: sent again, it changes nothing
      expect(await choose(a, b, 'unblock_requests', undefined, { device: 'phone', seq: 5, seen })).toBe('superseded');
      expect(await standing(a, b)).toEqual(['requests', 'lifted']);
    });

    it('nor when a third browser had blocked them too', async () => {
      const [a, b] = [await person(), await person()];
      const at = Date.now() - 1;
      await choose(a, b, 'block_requests', at, { device: 'phone', seq: 1 });
      await choose(a, b, 'block_requests', at, { device: 'tablet', seq: 1 });
      await choose(a, b, 'unblock_requests', undefined, { device: 'tab', seq: 1, seen: await look(a) });
      for (const device of ['phone', 'tablet']) expect(await choose(a, b, 'block_requests', at + HOUR, { device, seq: 1 })).toBe('superseded');
      expect(await standing(a, b)).toEqual(['lifted']);
    });

    it.each([
      ['an app that says neither count nor time', undefined, undefined],
      ['another browser', undefined, { device: 'phone', seq: 1 }],
      ['another browser, whose clock says earlier', -HOUR, { device: 'phone', seq: 1 }],
    ])('a Block made over their own by %s stays through an unblock from before it', async (_who, ago, from) => {
      const [a, b] = [await person(), await person()];
      await choose(a, b, 'block_requests', undefined, { device: 'tab', seq: 1 });
      const seen = await look(a);
      await new Promise((resolve) => setTimeout(resolve, 2));
      await choose(a, b, 'block_requests', ago === undefined ? undefined : Date.now() + ago, from);
      expect(await choose(a, b, 'unblock_requests', undefined, { device: 'tab', seq: 2, seen })).toBe('superseded');
      expect(await standing(a, b)).toEqual(['requests']);
      expect(await choose(a, b, 'unblock_requests', undefined, { device: 'tab', seq: 3, seen: await look(a) })).toBe('taken');
    });

    it('a late Block does not make the unblock after it lift another browser’s newer one', async () => {
      const [a, b] = [await person(), await person()];
      const seen = await look(a);
      await choose(a, b, 'block_requests', undefined, { device: 'phone', seq: 1 });
      // Both made before the phone's, by one browser; the road makes the Block look newer
      expect(await choose(a, b, 'block_requests', Date.now() + 400, { device: 'tab', seq: 1, seen })).toBe('taken');
      expect(await choose(a, b, 'unblock_requests', Date.now() + 400, { device: 'tab', seq: 2, seen })).toBe('superseded');
      expect(await standing(a, b)).toEqual(['requests']);
    });

    it('a Block that has its time but is not stored yet does not count as seen by a list read meanwhile', async () => {
      const [a, b] = [await person(), await person()];
      await choose(a, b, 'block_requests', undefined, { device: 'tab', seq: 1 });
      await prisma.$executeRawUnsafe(`CREATE FUNCTION stand_still_block() RETURNS trigger AS $$ BEGIN PERFORM pg_sleep(0.4); RETURN NEW; END $$ LANGUAGE plpgsql`);
      await prisma.$executeRawUnsafe(`CREATE TRIGGER stand_still_block BEFORE UPDATE ON "player_blocks" FOR EACH ROW EXECUTE FUNCTION stand_still_block()`);
      try {
        const phone = choose(a, b, 'block_requests', undefined, { device: 'phone', seq: 1 });
        await new Promise((resolve) => setTimeout(resolve, 150));
        const asked = Date.now();
        const { readAt } = await listFriends(a);
        // Either the list waited and holds the phone's Block, or it is not said to
        const waited = Date.now() - asked > 100;
        expect(await phone).toBe('taken');
        expect(await choose(a, b, 'unblock_requests', undefined, { device: 'tab', seq: 2, seen: new Date(readAt) })).toBe(waited ? 'taken' : 'superseded');
      } finally {
        await prisma.$executeRawUnsafe(`DROP TRIGGER stand_still_block ON "player_blocks"`);
        await prisma.$executeRawUnsafe(`DROP FUNCTION stand_still_block()`);
      }
    });
  });

  it('a request sent while its receiver blocks never reaches them', async () => {
    for (let round = 0; round < 20; round++) {
      const [a, b] = [await person(), await person()];
      await together(round, () => applyFriendAction(b, a, 'request'), () => applyFriendAction(a, b, 'block_requests'));
      expect(await rowOf(a, b)).toBeNull();
      expect(await heldBetween(a, b)).toBe(1);
    }
  }, 60_000);
});

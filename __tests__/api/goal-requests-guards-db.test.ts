/**
 * Disposable PostgreSQL only. One test per guard of the goal-share request queue (Opus read of #1189, L1, L2 and L5): remove any guard
 * below from lib/goal-requests.ts and one of these fails. Each test builds its own person, Brick and item, so none leans on another.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { answerRequest, claimReplies, goalRequest, retireUndeliverableReplies } from '@/lib/goal-requests';
import { POST as replies } from '@/app/api/bricks/items/goal-replies/route';

jest.mock('@/lib/bot-limits', () => ({ getBrickLimits: async () => ({ longestRun: 10 }) }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const token = randomUUID();
const previousToken = process.env.BOT_SERVICE_TOKEN;
const previousAdmins = process.env.SUPER_ADMINS;
const people: string[] = [];
const bots: string[] = [];
const items: string[] = [];

type World = { ownerId: string; botId: string; itemId: string; heldSince: Date; matrixUserId: string };

/** A person with a Brick and one paused check (held, due later), plus whatever a test overrides. */
async function world(over: { user?: object; bot?: object; item?: object } = {}): Promise<World> {
  const ownerId = randomUUID();
  const botId = randomUUID();
  const itemId = randomUUID();
  const heldSince = new Date(Date.now() - 60_000);
  const matrixUserId = `@${ownerId}:example.test`;
  people.push(ownerId);
  bots.push(botId);
  items.push(itemId);
  await prisma.user.create({ data: { id: ownerId, uuid: ownerId, email: `${ownerId}@example.test`, matrixChatId: matrixUserId, ...over.user }, select: { id: true } });
  await prisma.bot.create({ data: { id: botId, ownerId, name: 'Fig', ...over.bot }, select: { id: true } });
  await prisma.brickItem.create({
    data: { id: itemId, botId, ownerId, kind: 'watch', words: 'Private words', cadence: {}, timeZone: 'UTC', heldSince, nextDueAt: new Date(Date.now() + 3_600_000), ...over.item },
    select: { id: true },
  });
  return { ownerId, botId, itemId, heldSince, matrixUserId };
}

/** What a deleted Brick looks like (the database requires all three together). */
const gone = () => ({ deletedAt: new Date(), goneAt: new Date(), enabled: false });
const ask = (w: World, over: Record<string, unknown> = {}) =>
  goalRequest(w.botId, w.ownerId, { personId: w.ownerId, itemId: w.itemId, waitId: w.heldSince.toISOString(), action: 'ask', ...over } as Parameters<typeof goalRequest>[2]);
const rowsOf = (w: World) => prisma.goalShareRequest.findMany({ where: { itemId: w.itemId } });
/** An answered question, as the team's answer leaves it, ready to be told. */
const answered = (w: World, over: object = {}) =>
  prisma.goalShareRequest.create({
    data: { id: randomUUID(), itemId: w.itemId, heldSince: w.heldSince, ownerId: w.ownerId, botId: w.botId, answeredAt: new Date(), body: 'We saw it.', ...over },
  });
const mine = async (w: World) => (await claimReplies()).filter((r) => r.botId === w.botId);
const post = (data: object) =>
  replies(new NextRequest('http://localhost/api/test', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(data) }));

run('Goal-share request guards', () => {
  beforeAll(() => {
    process.env.BOT_SERVICE_TOKEN = token;
    process.env.SUPER_ADMINS = '';
  });

  afterAll(async () => {
    for (const [name, value] of Object.entries({ BOT_SERVICE_TOKEN: previousToken, SUPER_ADMINS: previousAdmins })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await prisma.brickItem.deleteMany({ where: { id: { in: items } } });
    await prisma.bot.deleteMany({ where: { id: { in: bots } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
  });

  describe('asking (goalRequest) re-checks the owner and the pause inside its own transaction', () => {
    it('asks for a valid pause (the control for every case below)', async () => {
      const w = await world();
      expect(await ask(w)).toEqual({ status: 'held', canRaiseGoalsShare: false, asked: true, created: true });
      expect(await rowsOf(w)).toHaveLength(1);
    });

    it('refuses when the Brick changed owner: the owner given no longer owns it', async () => {
      const w = await world();
      const next = await world();
      await prisma.bot.update({ where: { id: w.botId }, data: { ownerId: next.ownerId } });
      // The person named is the new owner (so the identity check passes), but the owner id of the call is the old one
      expect(await ask(w, { personId: next.ownerId })).toEqual({ status: 'not_owner' });
      expect(await rowsOf(w)).toEqual([]);
    });

    it('refuses when the item belongs to another owner than the Brick now has', async () => {
      const w = await world();
      const next = await world();
      await prisma.bot.update({ where: { id: w.botId }, data: { ownerId: next.ownerId } });
      // The Brick moved to `next`, the item did not: asked as `next`, the item is not theirs
      expect(await goalRequest(w.botId, next.ownerId, { personId: next.ownerId, itemId: w.itemId, waitId: w.heldSince.toISOString(), action: 'ask' } as Parameters<typeof goalRequest>[2])).toEqual({ status: 'not_held' });
      expect(await rowsOf(w)).toEqual([]);
    });

    it('refuses an item of another Brick, even of the same owner', async () => {
      const w = await world();
      const other = randomUUID();
      bots.push(other);
      await prisma.bot.create({ data: { id: other, ownerId: w.ownerId, name: 'Plum' }, select: { id: true } });
      expect(await goalRequest(other, w.ownerId, { personId: w.ownerId, itemId: w.itemId, waitId: w.heldSince.toISOString(), action: 'ask' } as Parameters<typeof goalRequest>[2])).toEqual({ status: 'not_held' });
      expect(await rowsOf(w)).toEqual([]);
    });

    it.each([
      ['a switched-off Brick', { bot: { enabled: false } }],
      ['a deleted Brick', { bot: gone() }],
      ['a guest owner', { user: { isGuest: true } }],
    ])('refuses %s', async (_name, over) => {
      const w = await world(over);
      expect(await ask(w)).toEqual({ status: 'not_owner' });
      expect(await rowsOf(w)).toEqual([]);
    });

    it.each([
      ['a check that is not on', { item: { state: 'paused', nextDueAt: null } }],
      ['a reminder', { item: { kind: 'reminder' } }],
      ['a check that is already due (the pause has passed)', { item: { nextDueAt: new Date(Date.now() - 1_000) } }],
      ['a check with nothing due', { item: { nextDueAt: null } }],
    ])('refuses %s', async (_name, over) => {
      const w = await world(over);
      expect(await ask(w)).toEqual({ status: 'not_held' });
      expect(await rowsOf(w)).toEqual([]);
    });
  });

  describe('answering (answerRequest) and the delivery query only reach a recipient who still owns the Brick and the item', () => {
    const cases: [string, (w: World) => Promise<unknown>][] = [
      ['the Brick changed owner', async (w) => prisma.bot.update({ where: { id: w.botId }, data: { ownerId: (await world()).ownerId } })],
      ['the item changed owner', async (w) => prisma.brickItem.update({ where: { id: w.itemId }, data: { ownerId: (await world()).ownerId } })],
      ['the item moved to another Brick', async (w) => {
        const other = randomUUID();
        bots.push(other);
        await prisma.bot.create({ data: { id: other, ownerId: w.ownerId, name: 'Plum' }, select: { id: true } });
        return prisma.brickItem.update({ where: { id: w.itemId }, data: { botId: other } });
      }],
      ['the item was deleted', (w) => prisma.brickItem.update({ where: { id: w.itemId }, data: { state: 'deleted', nextDueAt: null } })],
      ['the Brick was deleted', (w) => prisma.bot.update({ where: { id: w.botId }, data: gone() })],
      ['the Brick is switched off', (w) => prisma.bot.update({ where: { id: w.botId }, data: { enabled: false } })],
      ['the owner is a guest', (w) => prisma.user.update({ where: { id: w.ownerId }, data: { isGuest: true } })],
    ];

    it('answers an unanswered question of a valid recipient (the control)', async () => {
      const w = await world();
      const q = await answered(w, { answeredAt: null, body: null });
      expect(await answerRequest(q.id, 'Hello')).toBe(true);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'Hello', answeredAt: expect.any(Date) });
    });

    it.each(cases)('does not take an answer after %s', async (_name, change) => {
      const w = await world();
      const q = await answered(w, { answeredAt: null, body: null });
      await change(w);
      expect(await answerRequest(q.id, 'Hello')).toBe(false);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: null, answeredAt: null });
    });

    it.each(cases)('never claims an answer for delivery after %s', async (_name, change) => {
      const w = await world();
      await answered(w);
      await change(w);
      expect(await mine(w)).toEqual([]);
    });
  });

  describe('delivery is claimed once and confirmed once (L2)', () => {
    it('does not claim a told answer again, even after the lease has run out', async () => {
      const w = await world();
      const q = await answered(w);
      expect(await mine(w)).toEqual([{ id: q.id, botId: w.botId, matrixUserId: w.matrixUserId, body: 'We saw it.' }]);
      expect(await (await post({ told: q.id })).json()).toEqual({ ok: true });
      // The lease of the first claim is long past: only `told_at IS NULL` stops a second delivery
      await prisma.goalShareRequest.update({ where: { id: q.id }, data: { claimedAt: new Date(0) } });
      expect(await mine(w)).toEqual([]);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: null, toldAt: expect.any(Date) });
    });

    it('does not claim an answer again inside its lease, and does again after it', async () => {
      const w = await world();
      const q = await answered(w);
      expect(await mine(w)).toHaveLength(1);
      expect(await mine(w)).toEqual([]);
      await prisma.goalShareRequest.update({ where: { id: q.id }, data: { claimedAt: new Date(Date.now() - 11 * 60_000) } });
      expect(await mine(w)).toHaveLength(1);
    });

    it('confirms nothing for an answer that was never claimed, and keeps its words', async () => {
      const w = await world();
      const q = await answered(w);
      expect(await (await post({ told: q.id })).json()).toEqual({ ok: true });
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'We saw it.', toldAt: null, claimedAt: null });
      expect(await mine(w)).toHaveLength(1);
    });

    it('confirms once: a second confirmation does not move the time', async () => {
      const w = await world();
      const q = await answered(w);
      await mine(w);
      await post({ told: q.id });
      const first = (await prisma.goalShareRequest.findUnique({ where: { id: q.id } }))!.toldAt;
      await new Promise((resolve) => setTimeout(resolve, 5));
      await post({ told: q.id });
      expect((await prisma.goalShareRequest.findUnique({ where: { id: q.id } }))!.toldAt).toEqual(first);
    });
  });

  describe('an answer that can never be told does not keep the team\u2019s words (L5)', () => {
    it.each([
      ['the Brick was deleted', (w: World) => prisma.bot.update({ where: { id: w.botId }, data: gone() })],
      ['the item was deleted', (w: World) => prisma.brickItem.update({ where: { id: w.itemId }, data: { state: 'deleted', nextDueAt: null } })],
      ['the owner has no chat to be told in', (w: World) => prisma.user.update({ where: { id: w.ownerId }, data: { matrixChatId: null } })],
      ['the owner is a guest', (w: World) => prisma.user.update({ where: { id: w.ownerId }, data: { isGuest: true } })],
      ['the Brick belongs to someone else now', async (w: World) => prisma.bot.update({ where: { id: w.botId }, data: { ownerId: (await world()).ownerId } })],
    ])('clears the words when %s, and keeps the row as the proof it was asked', async (_name, change) => {
      const w = await world();
      const q = await answered(w);
      await change(w);
      expect(await mine(w)).toEqual([]);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: null, toldAt: expect.any(Date), answeredAt: expect.any(Date) });
      // Still one question for this pause: the unique key and the "asked" flag see it
      expect(await rowsOf(w)).toHaveLength(1);
    });

    it('keeps the words of a Brick that is only switched off, and tells them when it is back', async () => {
      const w = await world();
      const q = await answered(w);
      await prisma.bot.update({ where: { id: w.botId }, data: { enabled: false } });
      expect(await mine(w)).toEqual([]);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'We saw it.', toldAt: null });
      await prisma.bot.update({ where: { id: w.botId }, data: { enabled: true } });
      expect(await mine(w)).toEqual([{ id: q.id, botId: w.botId, matrixUserId: w.matrixUserId, body: 'We saw it.' }]);
    });

    it('leaves an answer that can be told, and one already told, as they are', async () => {
      const ready = await world();
      const readyRow = await answered(ready);
      const told = await world();
      const toldRow = await answered(told, { body: null, claimedAt: new Date(0), toldAt: new Date(1000) });
      await retireUndeliverableReplies();
      expect(await prisma.goalShareRequest.findUnique({ where: { id: readyRow.id } })).toMatchObject({ body: 'We saw it.', toldAt: null });
      expect(await prisma.goalShareRequest.findUnique({ where: { id: toldRow.id } })).toMatchObject({ toldAt: new Date(1000) });
    });

    it('does not touch a question nobody has answered yet', async () => {
      const w = await world({ bot: gone() });
      const q = await answered(w, { answeredAt: null, body: null });
      await retireUndeliverableReplies();
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ answeredAt: null, toldAt: null });
    });

    it('also does not ask again for the same pause after it was retired', async () => {
      const w = await world();
      await answered(w);
      await prisma.user.update({ where: { id: w.ownerId }, data: { matrixChatId: null } });
      await mine(w);
      expect(await ask(w)).toMatchObject({ status: 'held', asked: true, created: false });
      expect(await rowsOf(w)).toHaveLength(1);
    });
  });
});

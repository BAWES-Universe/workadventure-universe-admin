/**
 * Disposable PostgreSQL only. One test per guard of the goal-share request queue (Opus read of #1189, L1, L2 and L5): remove any guard
 * below from lib/goal-requests.ts and one of these fails. Each test builds its own person, Brick and item, so none leans on another.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { answerRequest, claimReplies, confirmReply, goalRequest, pendingRequests, replyStillDeliverable, retireUndeliverableReplies } from '@/lib/goal-requests';
import { GET as inbox, POST as answerRoute } from '@/app/api/admin/goal-requests/route';
import { PUT as chatIdRoute } from '@/app/api/members/[memberUUID]/chatId/route';
import { signChatLink } from '@/lib/chat-link-proof';
import { POST as replies } from '@/app/api/bricks/items/goal-replies/route';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
const mockLimits = { longestRun: 10 };
jest.mock('@/lib/bot-limits', () => ({ getBrickLimits: async () => mockLimits }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const token = randomUUID();
const PROOF_SECRET = 'a-shared-secret-of-at-least-32-chars!!';
const previousProof = process.env.CHAT_LINK_PROOF_SECRET;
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
  await prisma.user.create({ data: { id: ownerId, uuid: ownerId, email: `${ownerId}@example.test`, matrixChatId: matrixUserId, matrixChatVerifiedAt: new Date(), matrixChatVerifiedId: matrixUserId, ...over.user }, select: { id: true } });
  await prisma.bot.create({ data: { id: botId, ownerId, name: 'Fig', ...over.bot }, select: { id: true } });
  await prisma.brickItem.create({
    data: { id: itemId, botId, ownerId, kind: 'watch', words: 'Private words', cadence: {}, timeZone: 'UTC', heldSince, nextDueAt: new Date(Date.now() + 3_600_000), ...over.item },
    select: { id: true },
  });
  return { ownerId, botId, itemId, heldSince, matrixUserId };
}

/** What a deleted Brick looks like (the database requires all three together). */
const gone = () => ({ deletedAt: new Date(Date.now() - 86_400_000), goneAt: new Date(Date.now() - 1_000), enabled: false });
/** A deletion the owner can still Undo (the Undo days are not over). */
const deleting = () => ({ deletedAt: new Date(), goneAt: new Date(Date.now() + 86_400_000), enabledBeforeDelete: true, enabled: false });
const undone = () => ({ deletedAt: null, goneAt: null, enabledBeforeDelete: null, enabled: true });
const ask = (w: World, over: Record<string, unknown> = {}) =>
  goalRequest(w.botId, w.ownerId, { personId: w.ownerId, itemId: w.itemId, waitId: w.heldSince.toISOString(), action: 'ask', ...over } as Parameters<typeof goalRequest>[2]);
const rowsOf = (w: World) => prisma.goalShareRequest.findMany({ where: { itemId: w.itemId } });
/** An answered question, as the team's answer leaves it, ready to be told. */
const answered = (w: World, over: object = {}) =>
  prisma.goalShareRequest.create({
    data: { id: randomUUID(), itemId: w.itemId, heldSince: w.heldSince, ownerId: w.ownerId, botId: w.botId, answeredAt: new Date(), body: 'We saw it.', ...over },
  });
const mine = async (w: World) => (await claimReplies()).filter((r) => r.botId === w.botId);
/** What Game sends back for a claim: the destination exactly as it was handed out. */
const sent = (claim: { id: string; ownerId: string; matrixUserId: string; lease: string }) => ({ id: claim.id, ownerId: claim.ownerId, matrixUserId: claim.matrixUserId, lease: claim.lease });
/** The same without the reply id, as the route takes it next to `told` or `check`. */
const dest = (claim: { ownerId: string; matrixUserId: string; lease: string }) => ({ ownerId: claim.ownerId, matrixUserId: claim.matrixUserId, lease: claim.lease });
/** The Matrix event a send returns. */
const EVENT = '$event-1:example.test';
const claimOf = (w: World, q: { id: string }, over: object = {}) => ({ id: q.id, ownerId: w.ownerId, matrixUserId: w.matrixUserId, lease: expect.stringMatching(/^\d{4}-/), botId: w.botId, body: 'We saw it.', ...over });
const post = (data: object) =>
  replies(new NextRequest('http://localhost/api/test', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(data) }));

run('Goal-share request guards', () => {
  beforeAll(() => {
    process.env.ADMIN_API_TOKEN = process.env.ADMIN_API_TOKEN || 'admin-test-token';
    process.env.CHAT_LINK_PROOF_SECRET = PROOF_SECRET;
    process.env.BOT_SERVICE_TOKEN = token;
    process.env.SUPER_ADMINS = '';
  });

  afterAll(async () => {
    for (const [name, value] of Object.entries({ BOT_SERVICE_TOKEN: previousToken, SUPER_ADMINS: previousAdmins, CHAT_LINK_PROOF_SECRET: previousProof })) {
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

    it('judges the due time after the wait for the check\u2019s row, not before it (CodeRabbit on #1189 round 6, row 5)', async () => {
      const w = await world();
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let locked!: () => void;
      const hasLock = new Promise<void>((resolve) => { locked = resolve; });
      const blocker = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM brick_items WHERE id = ${w.itemId} FOR UPDATE`;
        locked();
        await held;
        // Due soon (still ahead of the clock the asker read before it began waiting), and gone by the time it gets the row
        await tx.$executeRaw`UPDATE brick_items SET next_due_at = ${new Date(Date.now() + 300)} WHERE id = ${w.itemId}`;
        await new Promise((resolve) => setTimeout(resolve, 700));
      });
      await hasLock;
      const asked = ask(w);
      await new Promise((resolve) => setTimeout(resolve, 200));
      release();
      await blocker;
      expect(await asked).toEqual({ status: 'not_held' });
      expect(await rowsOf(w)).toHaveLength(0);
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
      expect(await answerRequest(q.id, 'Hello')).toEqual({ waiting: null });
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'Hello', answeredAt: expect.any(Date) });
    });

    it.each(cases)('does not take an answer after %s', async (_name, change) => {
      const w = await world();
      const q = await answered(w, { answeredAt: null, body: null });
      await change(w);
      expect(await answerRequest(q.id, 'Hello')).toBeNull();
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
      const [claim] = await mine(w);
      expect(claim).toEqual(claimOf(w, q));
      expect(await (await post({ told: q.id, ...dest(claim), eventId: EVENT })).json()).toEqual({ ok: true });
      // The lease of the first claim is long past: only `told_at IS NULL` stops a second delivery
      await prisma.goalShareRequest.update({ where: { id: q.id }, data: { claimedAt: new Date(0), claimExpiresAt: new Date(1000) } });
      expect(await mine(w)).toEqual([]);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: null, toldAt: expect.any(Date) });
    });

    it('does not claim an answer again inside its lease, and does again after it', async () => {
      const w = await world();
      const q = await answered(w);
      expect(await mine(w)).toHaveLength(1);
      expect(await mine(w)).toEqual([]);
      await prisma.goalShareRequest.update({ where: { id: q.id }, data: { claimedAt: new Date(Date.now() - 11 * 60_000), claimExpiresAt: new Date(Date.now() - 60_000) } });
      expect(await mine(w)).toHaveLength(1);
    });

    it('confirms nothing for an answer that was never claimed, and keeps its words', async () => {
      const w = await world();
      const q = await answered(w);
      // Nothing was claimed, so there is no lease to confirm: a made-up one confirms nothing
      expect(await (await post({ told: q.id, ownerId: w.ownerId, matrixUserId: w.matrixUserId, lease: new Date().toISOString(), eventId: EVENT })).json()).toEqual({ ok: false });
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'We saw it.', toldAt: null, claimedAt: null });
      expect(await mine(w)).toHaveLength(1);
    });

    it('confirms once: a second confirmation does not move the time', async () => {
      const w = await world();
      const q = await answered(w);
      const [claim] = await mine(w);
      expect(await (await post({ told: q.id, ...dest(claim), eventId: EVENT })).json()).toEqual({ ok: true });
      const first = (await prisma.goalShareRequest.findUnique({ where: { id: q.id } }))!.toldAt;
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(await (await post({ told: q.id, ...dest(claim), eventId: EVENT })).json()).toEqual({ ok: true });
      expect((await prisma.goalShareRequest.findUnique({ where: { id: q.id } }))!.toldAt).toEqual(first);
    });
  });

  describe('an answer that can never be told does not keep the team\u2019s words (L5)', () => {
    it.each([
      ['the item was deleted', (w: World) => prisma.brickItem.update({ where: { id: w.itemId }, data: { state: 'deleted', nextDueAt: null } })],
      ['the owner is a guest', (w: World) => prisma.user.update({ where: { id: w.ownerId }, data: { isGuest: true } })],
      ['the Brick belongs to someone else now', async (w: World) => prisma.bot.update({ where: { id: w.botId }, data: { ownerId: (await world()).ownerId } })],
    ])('clears the words when %s, and keeps the row as the proof it was asked', async (_name, change) => {
      const w = await world();
      const q = await answered(w);
      await change(w);
      expect(await mine(w)).toEqual([]);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: null, toldAt: null, retiredAt: expect.any(Date), answeredAt: expect.any(Date) });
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
      expect(await mine(w)).toEqual([claimOf(w, q)]);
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

    it('keeps the row as the proof, so the same pause cannot be recorded twice', async () => {
      const w = await world();
      await answered(w);
      await prisma.brickItem.update({ where: { id: w.itemId }, data: { state: 'deleted', nextDueAt: null } });
      await mine(w);
      await expect(answered(w, { answeredAt: null, body: null })).rejects.toThrow();
      expect(await rowsOf(w)).toHaveLength(1);
    });
  });

  describe('an owner whose chat link is missing keeps the answer until the link comes back (CodeRabbit on #1189, Major)', () => {
    it('keeps the words and does not claim while the link is missing, then tells them at the new link', async () => {
      const w = await world();
      const q = await answered(w);
      await prisma.user.update({ where: { id: w.ownerId }, data: { matrixChatId: null } });
      expect(await mine(w)).toEqual([]);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'We saw it.', toldAt: null, claimedAt: null });
      const relinked = `@again-${w.ownerId}:example.test`;
      await prisma.user.update({ where: { id: w.ownerId }, data: { matrixChatId: relinked, matrixChatVerifiedId: relinked } });
      // Never through the old link: the claim carries the link the owner has now
      expect(await mine(w)).toEqual([claimOf(w, q, { matrixUserId: relinked })]);
    });

    it('takes an answer while the link is missing, and still tells it after the link comes back (nothing erased, the admin is not left with a lost "queued")', async () => {
      const w = await world();
      const q = await answered(w, { answeredAt: null, body: null });
      await prisma.user.update({ where: { id: w.ownerId }, data: { matrixChatId: null } });
      expect(await answerRequest(q.id, 'Hello')).toEqual({ waiting: 'chat_link' });
      expect(await mine(w)).toEqual([]);
      expect(await mine(w)).toEqual([]);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'Hello', toldAt: null });
      await prisma.user.update({ where: { id: w.ownerId }, data: { matrixChatId: w.matrixUserId } });
      expect(await mine(w)).toEqual([claimOf(w, q, { body: 'Hello' })]);
    });
  });

  describe('a claim stays bound to the person and link it was made for, through the send and the confirmation (CodeRabbit on #1189, Minor)', () => {
    const claimed = async () => {
      const w = await world();
      const q = await answered(w);
      const [claim] = await mine(w);
      return { w, q, claim };
    };

    it('lets a send go ahead for the current claim at the same link', async () => {
      const { claim } = await claimed();
      expect(await replyStillDeliverable(sent(claim))).toBe(true);
    });

    it('refuses the send when the link moved to another account after the claim', async () => {
      const { w, claim } = await claimed();
      const other = await world({ user: { matrixChatId: null } });
      await prisma.user.update({ where: { id: w.ownerId }, data: { matrixChatId: null } });
      await prisma.user.update({ where: { id: other.ownerId }, data: { matrixChatId: w.matrixUserId } });
      expect(await replyStillDeliverable(sent(claim))).toBe(false);
    });

    it('refuses the send when the link was cleared, or changed to another id, after the claim', async () => {
      const first = await claimed();
      await prisma.user.update({ where: { id: first.w.ownerId }, data: { matrixChatId: null } });
      expect(await replyStillDeliverable(sent(first.claim))).toBe(false);
      const second = await claimed();
      await prisma.user.update({ where: { id: second.w.ownerId }, data: { matrixChatId: `@moved-${second.w.ownerId}:example.test` } });
      expect(await replyStillDeliverable(sent(second.claim))).toBe(false);
    });

    it('refuses the send for another owner, another lease, a reply nobody claimed, a told reply, and a Brick that changed hands', async () => {
      const { w, q, claim } = await claimed();
      expect(await replyStillDeliverable({ ...sent(claim), ownerId: (await world()).ownerId })).toBe(false);
      expect(await replyStillDeliverable({ ...sent(claim), lease: new Date(0).toISOString() })).toBe(false);
      const unclaimed = await world();
      const row = await answered(unclaimed);
      expect(await replyStillDeliverable({ id: row.id, ownerId: unclaimed.ownerId, matrixUserId: unclaimed.matrixUserId, lease: new Date().toISOString() })).toBe(false);
      await prisma.bot.update({ where: { id: w.botId }, data: { ownerId: (await world()).ownerId } });
      expect(await replyStillDeliverable(sent(claim))).toBe(false);
      await prisma.bot.update({ where: { id: w.botId }, data: { ownerId: w.ownerId } });
      expect(await replyStillDeliverable(sent(claim))).toBe(true);
      expect(await confirmReply(sent(claim), EVENT)).toBe('told');
      expect(await replyStillDeliverable(sent(claim))).toBe(false);
      expect(q.id).toBe(claim.id);
    });

    it('refuses the send for a told reply even if its words were kept, and for a reply with no words', async () => {
      const { q, claim } = await claimed();
      await prisma.goalShareRequest.update({ where: { id: q.id }, data: { toldAt: new Date() } });
      expect(await replyStillDeliverable(sent(claim))).toBe(false);
      await prisma.goalShareRequest.update({ where: { id: q.id }, data: { toldAt: null, body: null } });
      expect(await replyStillDeliverable(sent(claim))).toBe(false);
    });

    it('refuses the send after the claim ran out and another delivery took over', async () => {
      const { w, q, claim } = await claimed();
      await prisma.goalShareRequest.update({ where: { id: q.id }, data: { claimedAt: new Date(Date.now() - 11 * 60_000), claimExpiresAt: new Date(Date.now() - 60_000) } });
      const [again] = await mine(w);
      expect(again.id).toBe(q.id);
      expect(await replyStillDeliverable(sent(claim))).toBe(false);
      expect(await replyStillDeliverable(sent(again))).toBe(true);
    });

    it('records a send that really happened to the claimed address although the owner relinked afterwards, and never hands the answer out again (CodeRabbit on #1189 round 5, row 6)', async () => {
      const { w, q, claim } = await claimed();
      const moved = `@moved-${w.ownerId}:example.test`;
      await prisma.user.update({ where: { id: w.ownerId }, data: { matrixChatId: moved, matrixChatVerifiedId: moved } });
      // The check before a send would now refuse (the link moved), but a send that was already made is recorded, with its event and without the words.
      expect(await replyStillDeliverable(sent(claim))).toBe(false);
      expect(await (await post({ told: q.id, ...dest(claim), eventId: EVENT })).json()).toEqual({ ok: true });
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: null, toldAt: expect.any(Date), toldEventId: EVENT, claimedMatrixId: w.matrixUserId });
      await prisma.goalShareRequest.update({ where: { id: q.id }, data: { claimedAt: new Date(Date.now() - 11 * 60_000), claimExpiresAt: new Date(Date.now() - 60_000) } });
      expect(await mine(w)).toEqual([]);
    });

    it('still refuses a confirmation that names another address than the claim stored, even for the owner\u2019s current link', async () => {
      const { w, q, claim } = await claimed();
      const moved = `@moved-${w.ownerId}:example.test`;
      await prisma.user.update({ where: { id: w.ownerId }, data: { matrixChatId: moved, matrixChatVerifiedId: moved } });
      expect(await confirmReply({ ...sent(claim), matrixUserId: moved }, EVENT)).toBe('refused');
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'We saw it.', toldAt: null });
      await prisma.goalShareRequest.update({ where: { id: q.id }, data: { claimedAt: new Date(Date.now() - 11 * 60_000), claimExpiresAt: new Date(Date.now() - 60_000) } });
      expect(await mine(w)).toEqual([claimOf(w, q, { matrixUserId: moved })]);
    });

    it('refuses a confirmation for another owner, or with another lease, and keeps the words', async () => {
      const { w, q, claim } = await claimed();
      expect(await confirmReply({ ...sent(claim), ownerId: (await world()).ownerId }, EVENT)).toBe('refused');
      expect(await confirmReply({ ...sent(claim), lease: new Date(0).toISOString() }, EVENT)).toBe('refused');
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'We saw it.', toldAt: null });
      expect(await confirmReply(sent(claim), EVENT)).toBe('told');
      expect(await confirmReply(sent(claim), EVENT)).toBe('told');
      expect(w.ownerId).toBe(claim.ownerId);
    });

    it('serves the check and the confirmation only with the whole destination', async () => {
      const { w, q, claim } = await claimed();
      expect((await post({ told: q.id })).status).toBe(400);
      expect((await post({ told: q.id, ...dest(claim) })).status).toBe(400);
      expect((await post({ told: q.id, ...dest(claim), eventId: 'not-an-event' })).status).toBe(400);
      expect((await post({ check: q.id })).status).toBe(400);
      expect((await post({ check: q.id, ...dest(claim), extra: 1 })).status).toBe(400);
      expect(await (await post({ check: q.id, ...dest(claim) })).json()).toEqual({ ok: true });
      expect(await (await post({ check: q.id, ...dest(claim), matrixUserId: '@someone-else:example.test' })).json()).toEqual({ ok: false });
      expect(w.matrixUserId).toBe(claim.matrixUserId);
    });
  });

  describe('a link another Orbit account also holds is never a reply address (CodeRabbit on #1189 round 2)', () => {
    it('keeps the answer and claims nothing while two accounts hold the Matrix id, and tells it once the link is the owner\u2019s alone', async () => {
      const w = await world();
      const q = await answered(w);
      const other = await world({ user: { matrixChatId: w.matrixUserId } });
      expect(await mine(w)).toEqual([]);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'We saw it.', toldAt: null, claimedAt: null });
      await prisma.user.update({ where: { id: other.ownerId }, data: { matrixChatId: null } });
      expect(await mine(w)).toEqual([claimOf(w, q)]);
    });

    it('refuses the send when a second account takes the Matrix id after the claim', async () => {
      const w = await world();
      const q = await answered(w);
      const [claim] = await mine(w);
      expect(await replyStillDeliverable(sent(claim))).toBe(true);
      const other = await world({ user: { matrixChatId: w.matrixUserId } });
      expect(await replyStillDeliverable(sent(claim))).toBe(false);
      expect(await (await post({ check: q.id, ...dest(claim) })).json()).toEqual({ ok: false });
      await prisma.user.update({ where: { id: other.ownerId }, data: { matrixChatId: null } });
      expect(await replyStillDeliverable(sent(claim))).toBe(true);
    });
  });

  describe('a confirmation checks the owner, the Brick and the check again (CodeRabbit on #1189 round 2)', () => {
    const claimed = async () => {
      const w = await world();
      const q = await answered(w);
      const [claim] = await mine(w);
      return { w, q, claim };
    };

    it.each([
      ['the Brick changed hands', async (w: World) => prisma.bot.update({ where: { id: w.botId }, data: { ownerId: (await world()).ownerId } })],
      ['the check changed hands', async (w: World) => prisma.brickItem.update({ where: { id: w.itemId }, data: { ownerId: (await world()).ownerId } })],
      ['the check moved to another Brick', async (w: World) => {
        const other = randomUUID();
        bots.push(other);
        await prisma.bot.create({ data: { id: other, ownerId: w.ownerId, name: 'Plum' }, select: { id: true } });
        return prisma.brickItem.update({ where: { id: w.itemId }, data: { botId: other } });
      }],
      ['the Brick was deleted', (w: World) => prisma.bot.update({ where: { id: w.botId }, data: gone() })],
      ['the check was deleted', (w: World) => prisma.brickItem.update({ where: { id: w.itemId }, data: { state: 'deleted', nextDueAt: null } })],
      ['the owner became a guest', (w: World) => prisma.user.update({ where: { id: w.ownerId }, data: { isGuest: true } })],
    ])('refuses to record a send after %s, and nothing is written', async (_name, change) => {
      const { w, q, claim } = await claimed();
      await change(w);
      expect(await confirmReply(sent(claim), EVENT)).toBe('refused');
      expect(await (await post({ told: q.id, ...dest(claim), eventId: EVENT })).json()).toEqual({ ok: false });
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ toldAt: null, toldEventId: null });
    });

    it('records a send for a Brick that is only switched off (the message went to the right person), with the event and without the words', async () => {
      const { w, q, claim } = await claimed();
      await prisma.bot.update({ where: { id: w.botId }, data: { enabled: false } });
      expect(await confirmReply(sent(claim), EVENT)).toBe('told');
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: null, toldAt: expect.any(Date), toldEventId: EVENT });
    });

    it('keeps the words of a refused send for a Brick whose days are over but is not purged yet, and the purge removes them with the Brick', async () => {
      const { w, q, claim } = await claimed();
      await prisma.bot.update({ where: { id: w.botId }, data: gone() });
      expect(await confirmReply(sent(claim), EVENT)).toBe('refused');
      await mine(w);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'We saw it.', retiredAt: null, toldAt: null });
      await prisma.bot.delete({ where: { id: w.botId } });
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toBeNull();
    });
  });

  describe('a link nobody has checked is not a reply address (CodeRabbit on #1189 round 3, Major)', () => {
    it('keeps the answer and claims nothing while the link has no check stamp, then tells it once the game vouches for the link', async () => {
      const w = await world({ user: { matrixChatVerifiedAt: null } });
      const q = await answered(w);
      expect(await mine(w)).toEqual([]);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'We saw it.', toldAt: null, retiredAt: null, claimedAt: null });
      await prisma.user.update({ where: { id: w.ownerId }, data: { matrixChatVerifiedAt: new Date(), matrixChatVerifiedId: w.matrixUserId } });
      expect(await mine(w)).toEqual([claimOf(w, q)]);
    });

    it('refuses the send when the stamp is gone after the claim, and when the link is taken off the owner', async () => {
      const w = await world();
      const q = await answered(w);
      const [claim] = await mine(w);
      expect(await replyStillDeliverable(sent(claim))).toBe(true);
      await prisma.user.update({ where: { id: w.ownerId }, data: { matrixChatVerifiedAt: null } });
      expect(await replyStillDeliverable(sent(claim))).toBe(false);
      expect(await (await post({ check: q.id, ...dest(claim) })).json()).toEqual({ ok: false });
    });
  });

  describe('a claim keeps the end it was given, and delivery needs the proof secret (CodeRabbit on #1189 round 7, rows 2 and 4)', () => {
    it('stores the end of the claim with the claim: the lease length in force then', async () => {
      const w = await world();
      const q = await answered(w);
      await mine(w);
      const row = await prisma.goalShareRequest.findUniqueOrThrow({ where: { id: q.id } });
      expect(row.claimExpiresAt!.getTime() - row.claimedAt!.getTime()).toBe(10 * 60_000);
    });

    it('does not end a claim early when the setting is lowered afterwards, and hands it out again once its own end has passed', async () => {
      const w = await world();
      const q = await answered(w);
      const [claim] = await mine(w);
      await prisma.goalShareRequest.update({ where: { id: q.id }, data: { claimedAt: new Date(Date.now() - 3 * 60_000), claimExpiresAt: new Date(Date.now() + 7 * 60_000) } });
      mockLimits.longestRun = 1;
      try {
        expect(await mine(w)).toEqual([]);
        expect(await replyStillDeliverable({ ...sent(claim), lease: new Date(Date.now() - 3 * 60_000).toISOString() })).toBe(false);
        await prisma.goalShareRequest.update({ where: { id: q.id }, data: { claimExpiresAt: new Date(Date.now() - 1000) } });
        expect(await mine(w)).toEqual([claimOf(w, q)]);
      } finally {
        mockLimits.longestRun = 10;
      }
    });

    it('hands nothing out, and passes no send, while this Orbit has no valid proof secret; the answer waits as chat_link and goes out when it is set', async () => {
      const w = await world();
      const q = await answered(w);
      const [claim] = await mine(w);
      const secret = process.env.CHAT_LINK_PROOF_SECRET;
      const second = await world();
      const sq = await answered(second);
      (getSessionUser as jest.Mock).mockResolvedValue({ isSuperAdmin: true });
      try {
        for (const value of [undefined, 'too-short']) {
          if (value === undefined) delete process.env.CHAT_LINK_PROOF_SECRET;
          else process.env.CHAT_LINK_PROOF_SECRET = value;
          expect(await mine(second)).toEqual([]);
          expect(await replyStillDeliverable(sent(claim))).toBe(false);
          expect(await (await post({ check: q.id, ...dest(claim) })).json()).toEqual({ ok: false });
          const listed = (await pendingRequests()).filter((r) => r.personId === second.ownerId);
          expect(listed).toEqual([expect.objectContaining({ answered: true, waiting: 'chat_link' })]);
          expect(await prisma.goalShareRequest.findUnique({ where: { id: sq.id } })).toMatchObject({ body: 'We saw it.', claimedAt: null });
        }
        // A send that was already made is still recorded
        delete process.env.CHAT_LINK_PROOF_SECRET;
        expect(await confirmReply(sent(claim), EVENT)).toBe('told');
      } finally {
        process.env.CHAT_LINK_PROOF_SECRET = secret;
      }
      expect(await mine(second)).toEqual([claimOf(second, sq)]);
    });
  });

  describe('a stamp counts only for the address it vouches for (CodeRabbit on #1189 round 6, rows 4, 7 and 8)', () => {
    it('keeps the answer and claims nothing while the stamp vouches for another address than the link now, then tells it once the game vouches for this one', async () => {
      // What a racing request, or an older Orbit that replaced the id without clearing the stamp, leaves behind
      const w = await world({ user: { matrixChatVerifiedId: '@someone-elses-before:example.test' } });
      const q = await answered(w);
      expect(await mine(w)).toEqual([]);
      expect(await pendingRequests().then((rows) => rows.filter((r) => r.personId === w.ownerId))).toEqual([expect.objectContaining({ answered: true, waiting: 'chat_link' })]);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'We saw it.', claimedAt: null });
      await prisma.user.update({ where: { id: w.ownerId }, data: { matrixChatVerifiedId: w.matrixUserId } });
      expect(await mine(w)).toEqual([claimOf(w, q)]);
    });

    it('refuses the send when an older Orbit replaced the address after the claim and left the stamp as it was', async () => {
      const w = await world();
      await answered(w);
      const [claim] = await mine(w);
      await prisma.user.update({ where: { id: w.ownerId }, data: { matrixChatId: `@replaced-${w.ownerId}:example.test` } });
      expect(await replyStillDeliverable(sent(claim))).toBe(false);
      expect(await replyStillDeliverable({ ...sent(claim), matrixUserId: `@replaced-${w.ownerId}:example.test` })).toBe(false);
    });
  });

  describe('a Brick whose deletion can still be Undone keeps its answer (CodeRabbit on #1189 round 3, Minor)', () => {
    it('keeps the words while Undo is possible and tells them after Undo', async () => {
      const w = await world();
      const q = await answered(w);
      await prisma.bot.update({ where: { id: w.botId }, data: deleting() });
      expect(await mine(w)).toEqual([]);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'We saw it.', toldAt: null, retiredAt: null });
      await prisma.bot.update({ where: { id: w.botId }, data: undone() });
      expect(await mine(w)).toEqual([claimOf(w, q)]);
    });

    it('does not judge a deletion final on the clock: after the days are over the answer is kept until the purge removes it with the Brick', async () => {
      const w = await world();
      const q = await answered(w);
      await prisma.bot.update({ where: { id: w.botId }, data: gone() });
      expect(await mine(w)).toEqual([]);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'We saw it.', retiredAt: null });
      await prisma.bot.delete({ where: { id: w.botId } });
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toBeNull();
    });

    it('keeps the answer when Undo is in flight (not yet committed) as the days run out and a poll comes (concurrent)', async () => {
      const w = await world();
      const q = await answered(w);
      await prisma.bot.update({ where: { id: w.botId }, data: { deletedAt: new Date(), goneAt: new Date(Date.now() + 400), enabledBeforeDelete: true, enabled: false } });
      const undoBegan = new Date();
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let matched = 0;
      const undo = prisma.$transaction(async (tx) => {
        // The same update lib/brick-delete.ts undoBrickDelete runs, before the days end (its own clock), and not yet committed
        matched = await tx.$executeRaw`UPDATE bots SET enabled = COALESCE(enabled_before_delete, true), deleted_at = NULL, gone_at = NULL, enabled_before_delete = NULL
          WHERE id = ${w.botId} AND owner_id = ${w.ownerId} AND room_id IS NULL AND deleted_at IS NOT NULL AND gone_at > ${undoBegan}`;
        await held;
      });
      await new Promise((resolve) => setTimeout(resolve, 600));
      // The days are over for every reader but Undo's own uncommitted write: a poll runs now
      await retireUndeliverableReplies();
      release();
      await undo;
      expect(matched).toBe(1);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'We saw it.', retiredAt: null, toldAt: null });
      expect(await mine(w)).toEqual([claimOf(w, q)]);
    });
  });

  describe('a confirmation tells a recorded send from a retired reply (CodeRabbit on #1189 round 3, Minor)', () => {
    it('does not call a retired reply told, and records no send or event for it', async () => {
      const w = await world();
      const q = await answered(w);
      const [claim] = await mine(w);
      // Game sent, then the Brick changed hands and a poll retired the reply before Game reported the event
      await prisma.bot.update({ where: { id: w.botId }, data: { ownerId: (await world()).ownerId } });
      await mine(w);
      expect(await confirmReply(sent(claim), EVENT)).toBe('retired');
      expect(await (await post({ told: q.id, ...dest(claim), eventId: EVENT })).json()).toEqual({ ok: false });
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: null, toldAt: null, toldEventId: null, retiredAt: expect.any(Date) });
    });

    it('never claims, checks or confirms a row marked retired, even if it still looks deliverable', async () => {
      const w = await world();
      const lease = new Date(Date.now() - 60_000);
      const q = await answered(w, { retiredAt: new Date(), claimedAt: lease });
      const unclaimed = await world();
      await answered(unclaimed, { retiredAt: new Date() });
      expect(await mine(unclaimed)).toEqual([]);
      expect(await mine(w)).toEqual([]);
      const claim = { id: q.id, ownerId: w.ownerId, matrixUserId: w.matrixUserId, lease: lease.toISOString() };
      expect(await replyStillDeliverable(claim)).toBe(false);
      expect(await confirmReply(claim, EVENT)).toBe('retired');
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ toldAt: null, toldEventId: null });
    });

    it('answers a repeat of a recorded confirmation as told, but only for the same claim and event', async () => {
      const w = await world();
      const q = await answered(w);
      const [claim] = await mine(w);
      expect(await confirmReply(sent(claim), EVENT)).toBe('told');
      expect(await confirmReply(sent(claim), EVENT)).toBe('told');
      expect(await confirmReply(sent(claim), '$another-event:example.test')).toBe('refused');
      expect(await confirmReply({ ...sent(claim), lease: new Date(0).toISOString() }, EVENT)).toBe('refused');
      expect(await confirmReply({ ...sent(claim), ownerId: (await world()).ownerId }, EVENT)).toBe('refused');
      expect(q.id).toBe(claim.id);
    });
  });

  describe('the admin is told what an answer waits for, and a stuck answer stays listed (Opus delta read of #1189, L2)', () => {
    const listed = async (w: World) => (await pendingRequests()).filter((r) => r.personId === w.ownerId);
    const asAdmin = (data?: object) => new NextRequest('http://localhost/api/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data ?? {}) });

    it('says nothing waits (null) for an answer Game can tell, and keeps it listed until it is told', async () => {
      const w = await world();
      const q = await answered(w, { answeredAt: null, body: null });
      expect(await listed(w)).toEqual([{ id: q.id, personId: w.ownerId, name: null, createdAt: expect.any(Date), answered: false, waiting: null }]);
      expect(await answerRequest(q.id, 'Hello')).toEqual({ waiting: null });
      expect(await listed(w)).toEqual([expect.objectContaining({ id: q.id, answered: true, waiting: null })]);
      const [claim] = await mine(w);
      expect(await listed(w)).toEqual([expect.objectContaining({ id: q.id, answered: true, waiting: null })]);
      expect(await confirmReply(sent(claim), EVENT)).toBe('told');
      expect(await listed(w)).toEqual([]);
    });

    it.each([
      ['the link was never checked by the game', { matrixChatVerifiedAt: null }, 'chat_link'],
      ['the owner has no chat link', { matrixChatId: null, matrixChatVerifiedAt: null }, 'chat_link'],
    ])('answers "waiting: chat_link" when %s, and lists the answer with that reason', async (_name, user, reason) => {
      const w = await world({ user });
      const q = await answered(w, { answeredAt: null, body: null });
      expect(await answerRequest(q.id, 'Hello')).toEqual({ waiting: reason });
      expect(await listed(w)).toEqual([expect.objectContaining({ id: q.id, answered: true, waiting: reason })]);
    });

    it('answers "waiting: chat_link" when another account holds the same Matrix id', async () => {
      const w = await world();
      await world({ user: { matrixChatId: w.matrixUserId } });
      const q = await answered(w, { answeredAt: null, body: null });
      expect(await answerRequest(q.id, 'Hello')).toEqual({ waiting: 'chat_link' });
    });

    it('lists an answer whose Brick is switched off, or being deleted with Undo still possible, with its reason, and drops it once the deletion is final', async () => {
      const off = await world();
      const offRow = await answered(off);
      await prisma.bot.update({ where: { id: off.botId }, data: { enabled: false } });
      expect(await listed(off)).toEqual([expect.objectContaining({ id: offRow.id, answered: true, waiting: 'switched_off' })]);
      const undo = await world();
      const undoRow = await answered(undo);
      await prisma.bot.update({ where: { id: undo.botId }, data: deleting() });
      expect(await listed(undo)).toEqual([expect.objectContaining({ id: undoRow.id, answered: true, waiting: 'brick_undo' })]);
      await prisma.bot.update({ where: { id: undo.botId }, data: { goneAt: new Date(Date.now() - 1_000) } });
      await mine(undo);
      expect(await listed(undo)).toEqual([]);
    });

    it('does not list a question whose Brick is switched off or deleted, or a guest\u2019s, and never shows the answer text', async () => {
      const w = await world({ bot: { enabled: false } });
      await answered(w, { answeredAt: null, body: null });
      expect(await listed(w)).toEqual([]);
      const open = await world();
      await answered(open);
      expect(JSON.stringify(await listed(open))).not.toContain('We saw it.');
    });

    it('does not list a reply marked retired, even if its recipient still looks valid', async () => {
      const w = await world();
      await answered(w, { retiredAt: new Date() });
      expect(await listed(w)).toEqual([]);
    });

    it('returns the reason from the admin route, and lists the stuck answer through it', async () => {
      const w = await world({ user: { matrixChatVerifiedAt: null } });
      const q = await answered(w, { answeredAt: null, body: null });
      (getSessionUser as jest.Mock).mockResolvedValue({ isSuperAdmin: true });
      const res = await answerRoute(asAdmin({ id: q.id, body: 'Hello' }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ queued: true, waiting: 'chat_link', setup: null });
      const { requests } = await (await inbox(asAdmin())).json();
      expect(requests.filter((r: { personId: string }) => r.personId === w.ownerId)).toEqual([{ id: q.id, personId: w.ownerId, name: null, createdAt: expect.any(String), answered: true, waiting: 'chat_link' }]);
      const again = await answerRoute(asAdmin({ id: q.id, body: 'Hello' }));
      expect(again.status).toBe(409);
    });
  });

  describe('a Brick deleted between the check and the send is not told twice after Undo (Opus delta read of #1189, L1)', () => {
    it('records the send while Undo is still possible, so nothing goes out again after Undo', async () => {
      const w = await world();
      const q = await answered(w);
      const [claim] = await mine(w);
      expect(await replyStillDeliverable(sent(claim))).toBe(true);
      await prisma.bot.update({ where: { id: w.botId }, data: deleting() });
      expect(await confirmReply(sent(claim), EVENT)).toBe('told');
      await prisma.bot.update({ where: { id: w.botId }, data: undone() });
      await prisma.goalShareRequest.update({ where: { id: q.id }, data: { claimedAt: new Date(0), claimExpiresAt: new Date(1000) } });
      expect(await mine(w)).toEqual([]);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: null, toldEventId: EVENT });
    });
  });

  describe('a claim keeps the destination it was made for (CodeRabbit on #1189 round 4, Minor)', () => {
    it('stores the claimed Matrix id with the lease, and the check and confirmation must name both', async () => {
      const w = await world();
      const q = await answered(w);
      const [claim] = await mine(w);
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ claimedMatrixId: w.matrixUserId });
      const relinked = `@again-${w.ownerId}:example.test`;
      await prisma.user.update({ where: { id: w.ownerId }, data: { matrixChatId: relinked, matrixChatVerifiedAt: new Date(), matrixChatVerifiedId: relinked } });
      // The original lease with the replacement address: refused, though the owner's current link is that address
      expect(await replyStillDeliverable({ ...sent(claim), matrixUserId: relinked })).toBe(false);
      expect(await confirmReply({ ...sent(claim), matrixUserId: relinked }, EVENT)).toBe('refused');
      expect(await prisma.goalShareRequest.findUnique({ where: { id: q.id } })).toMatchObject({ body: 'We saw it.', toldAt: null });
    });

    it('refuses a repeat confirmation that names another destination than the recorded claim', async () => {
      const w = await world();
      const q = await answered(w);
      const [claim] = await mine(w);
      expect(await confirmReply(sent(claim), EVENT)).toBe('told');
      const relinked = `@again-${w.ownerId}:example.test`;
      await prisma.user.update({ where: { id: w.ownerId }, data: { matrixChatId: relinked, matrixChatVerifiedId: relinked } });
      expect(await confirmReply({ ...sent(claim), matrixUserId: relinked }, EVENT)).toBe('refused');
      expect(await confirmReply({ ...sent(claim), matrixUserId: '@someone:example.test' }, EVENT)).toBe('refused');
      expect(q.id).toBe(claim.id);
    });

    it('takes a new destination with a new claim after the lease runs out', async () => {
      const w = await world();
      const q = await answered(w);
      const [first] = await mine(w);
      const relinked = `@again-${w.ownerId}:example.test`;
      await prisma.user.update({ where: { id: w.ownerId }, data: { matrixChatId: relinked, matrixChatVerifiedId: relinked } });
      await prisma.goalShareRequest.update({ where: { id: q.id }, data: { claimedAt: new Date(Date.now() - 11 * 60_000), claimExpiresAt: new Date(Date.now() - 60_000) } });
      const [second] = await mine(w);
      expect(second).toEqual(claimOf(w, q, { matrixUserId: relinked }));
      expect(await replyStillDeliverable(sent(first))).toBe(false);
      expect(await replyStillDeliverable(sent(second))).toBe(true);
    });
  });

  describe('the chat-link route saves a link only for one account (CodeRabbit on #1189 round 4, Major)', () => {
    const put = (identifier: string, chatId: string, proof?: { issuedAt?: string; signature?: string | null; secret?: string; identifier?: string; chatId?: string }) => {
      const issuedAt = proof?.issuedAt ?? String(Math.floor(Date.now() / 1000));
      const headers: Record<string, string> = { authorization: process.env.ADMIN_API_TOKEN as string, 'content-type': 'application/json' };
      if (proof) {
        headers['x-chat-link-issued-at'] = issuedAt;
        const signature = proof.signature === undefined ? signChatLink(proof.secret ?? PROOF_SECRET, proof.identifier ?? identifier, proof.chatId ?? chatId, issuedAt) : proof.signature;
        if (signature !== null) headers['x-chat-link-signature'] = signature;
      }
      return chatIdRoute(
        new NextRequest(`http://localhost/api/members/${encodeURIComponent(identifier)}/chatId`, { method: 'PUT', headers, body: JSON.stringify({ chatId }) }),
        { params: Promise.resolve({ memberUUID: encodeURIComponent(identifier) }) }
      );
    };
    const linkOf = (id: string) => prisma.user.findUnique({ where: { id }, select: { matrixChatId: true, matrixChatVerifiedAt: true } });

    it('rejects an identifier that is one person\u2019s uuid and another\u2019s email, and stamps neither', async () => {
      const a = await world({ user: { matrixChatId: null, matrixChatVerifiedAt: null } });
      const shared = `shared-${a.ownerId}@example.test`;
      await prisma.user.update({ where: { id: a.ownerId }, data: { uuid: shared } });
      const b = await world({ user: { matrixChatId: null, matrixChatVerifiedAt: null, email: shared } });
      const res = await put(shared, `@new-${a.ownerId}:example.test`);
      expect(res.status).toBe(409);
      for (const id of [a.ownerId, b.ownerId]) expect(await prisma.user.findUnique({ where: { id }, select: { matrixChatId: true, matrixChatVerifiedAt: true } })).toEqual({ matrixChatId: null, matrixChatVerifiedAt: null });
    });

    it('stamps the one account an identifier names, when the request carries a valid proof', async () => {
      const a = await world({ user: { matrixChatId: null, matrixChatVerifiedAt: null } });
      const chatId = `@new-${a.ownerId}:example.test`;
      const res = await put(a.ownerId, chatId, {});
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, verified: true });
      expect(await linkOf(a.ownerId)).toEqual({ matrixChatId: chatId, matrixChatVerifiedAt: expect.any(Date) });
    });

    it.each([
      ['no proof at all', undefined],
      ['a signature made with another secret', { secret: 'another-secret-of-at-least-32-chars!' }],
      ['a signature made for another member', { identifier: 'someone-else' }],
      ['a signature made for another chat id', { chatId: '@someone:example.test' }],
      ['a signature that expired', { issuedAt: String(Math.floor(Date.now() / 1000) - 600) }],
      ['a missing signature', { signature: null }],
      ['a malformed signature', { signature: 'nope' }],
    ])('saves the link but never stamps it for %s', async (_name, proof) => {
      const a = await world({ user: { matrixChatId: null, matrixChatVerifiedAt: null } });
      const chatId = `@new-${a.ownerId}:example.test`;
      const res = await put(a.ownerId, chatId, proof);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, verified: false });
      expect(await linkOf(a.ownerId)).toEqual({ matrixChatId: chatId, matrixChatVerifiedAt: null });
    });

    it('never stamps when the secret is not set on Orbit, even for a signature made with the usual one', async () => {
      const a = await world({ user: { matrixChatId: null, matrixChatVerifiedAt: null } });
      const chatId = `@new-${a.ownerId}:example.test`;
      delete process.env.CHAT_LINK_PROOF_SECRET;
      try {
        const res = await put(a.ownerId, chatId, {});
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ success: true, verified: false });
        expect(await linkOf(a.ownerId)).toEqual({ matrixChatId: chatId, matrixChatVerifiedAt: null });
      } finally {
        process.env.CHAT_LINK_PROOF_SECRET = PROOF_SECRET;
      }
    });

    it('clears an old stamp when an unsigned request changes the id, and keeps it when the id is the one on file', async () => {
      const a = await world();
      const stamped = (await linkOf(a.ownerId))!;
      expect(stamped.matrixChatVerifiedAt).toEqual(expect.any(Date));
      expect((await put(a.ownerId, a.matrixUserId)).status).toBe(200);
      expect(await linkOf(a.ownerId)).toEqual(stamped);
      expect((await put(a.ownerId, `@other-${a.ownerId}:example.test`)).status).toBe(200);
      expect(await linkOf(a.ownerId)).toEqual({ matrixChatId: `@other-${a.ownerId}:example.test`, matrixChatVerifiedAt: null });
    });

    it('waits for another request that holds the lock on the same Matrix id (CodeRabbit on #1189 round 5, row 1)', async () => {
      const holder = await world({ user: { matrixChatId: null, matrixChatVerifiedAt: null } });
      const chatId = `@contested-${holder.ownerId}:example.test`;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let locked!: () => void;
      const hasLock = new Promise<void>((resolve) => { locked = resolve; });
      const other = prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${chatId}, 0))`;
        locked();
        await held;
      });
      await hasLock;
      let done = false;
      const request = put(holder.ownerId, chatId, {}).then((res) => { done = true; return res; });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(done).toBe(false);
      release();
      await other;
      expect((await request).status).toBe(200);
      expect(await linkOf(holder.ownerId)).toEqual({ matrixChatId: chatId, matrixChatVerifiedAt: expect.any(Date) });
    });

    it('leaves one account holding a Matrix id when two accounts claim it at the same time', async () => {
      for (let round = 0; round < 8; round++) {
        const a = await world({ user: { matrixChatId: null, matrixChatVerifiedAt: null } });
        const b = await world({ user: { matrixChatId: null, matrixChatVerifiedAt: null } });
        const chatId = `@race-${round}-${a.ownerId}:example.test`;
        const results = await Promise.all([put(a.ownerId, chatId, {}), put(b.ownerId, chatId, {})]);
        expect(results.map((res) => res.status)).toEqual([200, 200]);
        const holders = await prisma.user.findMany({ where: { matrixChatId: chatId }, select: { id: true, matrixChatVerifiedAt: true } });
        expect(holders).toHaveLength(1);
        expect(holders[0].matrixChatVerifiedAt).toEqual(expect.any(Date));
      }
    });

    it('a signed request takes the id and the stamp off another account', async () => {
      const holder = await world();
      const taker = await world({ user: { matrixChatId: null, matrixChatVerifiedAt: null } });
      expect((await put(taker.ownerId, holder.matrixUserId, {})).status).toBe(200);
      expect(await linkOf(holder.ownerId)).toEqual({ matrixChatId: null, matrixChatVerifiedAt: null });
      expect(await linkOf(taker.ownerId)).toEqual({ matrixChatId: holder.matrixUserId, matrixChatVerifiedAt: expect.any(Date) });
    });

    it('an unsigned request takes the id off an account whose link nobody checked, and never stamps', async () => {
      const holder = await world({ user: { matrixChatVerifiedAt: null } });
      const taker = await world({ user: { matrixChatId: null, matrixChatVerifiedAt: null } });
      expect((await put(taker.ownerId, holder.matrixUserId)).status).toBe(200);
      expect(await linkOf(holder.ownerId)).toEqual({ matrixChatId: null, matrixChatVerifiedAt: null });
      expect(await linkOf(taker.ownerId)).toEqual({ matrixChatId: holder.matrixUserId, matrixChatVerifiedAt: null });
    });

    it('an unsigned request cannot take a checked link off another account: 409, nothing saved, and the owner\u2019s answer still goes out (Opus delta read of #1189, L1)', async () => {
      const holder = await world();
      const q = await answered(holder);
      const taker = await world({ user: { matrixChatId: null, matrixChatVerifiedAt: null } });
      for (const proof of [undefined, { signature: 'f'.repeat(64) }]) {
        const res = await put(taker.ownerId, holder.matrixUserId, proof);
        expect(res.status).toBe(409);
      }
      expect(await linkOf(holder.ownerId)).toEqual({ matrixChatId: holder.matrixUserId, matrixChatVerifiedAt: expect.any(Date) });
      expect(await linkOf(taker.ownerId)).toEqual({ matrixChatId: null, matrixChatVerifiedAt: null });
      expect(await mine(holder)).toEqual([claimOf(holder, q)]);
    });

    it('waits for a request holding the lock on the id the account holds now, not only the new id (a swap of two ids cannot cross)', async () => {
      const mover = await world();
      const target = `@target-${mover.ownerId}:example.test`;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let locked!: () => void;
      const hasLock = new Promise<void>((resolve) => { locked = resolve; });
      const other = prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${mover.matrixUserId}, 0))`;
        locked();
        await held;
      });
      await hasLock;
      let done = false;
      const request = put(mover.ownerId, target, {}).then((res) => { done = true; return res; });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(done).toBe(false);
      release();
      await other;
      expect((await request).status).toBe(200);
      expect(await linkOf(mover.ownerId)).toEqual({ matrixChatId: target, matrixChatVerifiedAt: expect.any(Date) });
    });

    it('reads the account row after locking it: a signed save that commits first is seen, and an unsigned save of the old id leaves no stamp behind (CodeRabbit on #1189 round 6, row 4)', async () => {
      const u = await world({ user: { matrixChatVerifiedAt: null, matrixChatVerifiedId: null } });
      const other = `@signed-${u.ownerId}:example.test`;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let locked!: () => void;
      const hasLock = new Promise<void>((resolve) => { locked = resolve; });
      const blocker = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${u.ownerId} FOR UPDATE`;
        locked();
        await held;
        // A signed save for another id commits while the unsigned save for the id on file waits for the row
        await tx.$executeRaw`UPDATE users SET matrix_chat_id = ${other}, matrix_chat_verified_at = now(), matrix_chat_verified_id = ${other} WHERE id = ${u.ownerId}`;
      });
      await hasLock;
      let done = false;
      const request = put(u.ownerId, u.matrixUserId).then((res) => { done = true; return res; });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(done).toBe(false);
      release();
      await blocker;
      expect((await request).status).toBe(200);
      expect(await prisma.user.findUnique({ where: { id: u.ownerId }, select: { matrixChatId: true, matrixChatVerifiedAt: true, matrixChatVerifiedId: true } })).toEqual({ matrixChatId: u.matrixUserId, matrixChatVerifiedAt: null, matrixChatVerifiedId: null });
    });

    it('two accounts swapping Matrix ids at the same time both get an answer, and neither id ends up held twice', async () => {
      for (let round = 0; round < 8; round++) {
        const a = await world();
        const b = await world();
        const results = await Promise.all([put(a.ownerId, b.matrixUserId, {}), put(b.ownerId, a.matrixUserId, {})]);
        expect(results.map((res) => res.status)).toEqual([200, 200]);
        for (const id of [a.matrixUserId, b.matrixUserId]) expect(await prisma.user.count({ where: { matrixChatId: id } })).toBeLessThanOrEqual(1);
      }
    });

    it('an answer waits for a link that was saved without a proof, and goes out once a signed request stamps it', async () => {
      const w = await world({ user: { matrixChatId: null, matrixChatVerifiedAt: null } });
      const q = await answered(w);
      const chatId = `@new-${w.ownerId}:example.test`;
      await put(w.ownerId, chatId);
      expect(await mine(w)).toEqual([]);
      await put(w.ownerId, chatId, {});
      expect(await mine(w)).toEqual([claimOf(w, q, { matrixUserId: chatId })]);
    });
  });
});

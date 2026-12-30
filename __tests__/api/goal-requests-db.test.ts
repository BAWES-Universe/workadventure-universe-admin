/** Disposable PostgreSQL only. Exercise the service, the admin handoff and the leased delivery together. */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { POST as goals } from '@/app/api/bricks/[id]/usage/goals/route';
import { GET as inbox, POST as answer } from '@/app/api/admin/goal-requests/route';
import { POST as replies } from '@/app/api/bricks/items/goal-replies/route';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/bot-limits', () => ({ getBrickLimits: async () => ({ longestRun: 10 }) }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const session = getSessionUser as jest.Mock;
const token = randomUUID();
const personId = randomUUID();
const email = `${personId}@example.test`;
const matrixUserId = `@${personId}:example.test`;
const botId = randomUUID();
const itemId = randomUUID();
const waitId = new Date().toISOString();
const context = { params: Promise.resolve({ id: botId }) };
const ask = { personId, itemId, waitId, action: 'ask' };
const request = (data: object = {}, key: string = token) => new NextRequest('http://localhost/api/test', {
  method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(data),
});
const post = async (input = {}) => (await goals(request({ ...ask, ...input }), context)).json();
const previous = { BOT_SERVICE_TOKEN: process.env.BOT_SERVICE_TOKEN, SUPER_ADMINS: process.env.SUPER_ADMINS, CHAT_LINK_PROOF_SECRET: process.env.CHAT_LINK_PROOF_SECRET };

run('A question about a held goal', () => {
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = token;
    process.env.SUPER_ADMINS = '';
    // Delivery needs a valid proof secret on Orbit (the missing case is tested in the guards suite): set one, whatever the developer's environment holds.
    process.env.CHAT_LINK_PROOF_SECRET = 'a-shared-secret-of-at-least-32-chars!!';
    await prisma.user.create({ data: { id: personId, uuid: personId, email, matrixChatId: matrixUserId, matrixChatVerifiedAt: new Date(), matrixChatVerifiedId: matrixUserId }, select: { id: true } });
    await prisma.bot.create({ data: { id: botId, ownerId: personId, name: 'Fig' }, select: { id: true } });
    await prisma.brickItem.create({
      data: {
        id: itemId, botId, ownerId: personId, kind: 'watch', words: 'Private words', cadence: {}, timeZone: 'UTC',
        heldSince: new Date(waitId), nextDueAt: new Date(Date.now() + 60_000),
      }, select: { id: true },
    });
  });

  afterAll(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await prisma.brickItem.deleteMany({ where: { id: itemId } });
    await prisma.bot.deleteMany({ where: { id: botId } });
    await prisma.user.deleteMany({ where: { id: personId } });
  });

  it('rejects a bad token, identity, wait and extra fields', async () => {
    expect((await goals(request(ask, 'bad'), context)).status).toBe(401);
    expect((await replies(request({}, 'bad'))).status).toBe(401);
    expect((await goals(request({ ...ask, category: 'apps' }), context)).status).toBe(400);
    expect((await goals(request({ ...ask, waitId: undefined }), context)).status).toBe(400);
    expect(await post({ personId: randomUUID() })).toEqual({ status: 'not_owner' });
    expect(await post({ waitId: new Date(0).toISOString() })).toEqual({ status: 'not_held' });
    expect(await post({ itemId: randomUUID() })).toEqual({ status: 'not_held' });
  });

  it('uses only the server role for the share option', async () => {
    process.env.SUPER_ADMINS = email.toUpperCase();
    try {
      expect(await post({ personId: email })).toEqual({ status: 'held', asked: false, created: false, canRaiseGoalsShare: true });
    } finally {
      process.env.SUPER_ADMINS = '';
    }
  });

  it('records once, allows one admin answer and retries the same DM until confirmation', async () => {
    expect(await post({ action: 'read' })).toEqual({ status: 'held', asked: false, created: false, canRaiseGoalsShare: false });
    const pair = await Promise.all([post(), post()]);
    expect(pair.map((r) => r.created).sort()).toEqual([false, true]);
    expect(await post({ action: 'read' })).toEqual({ status: 'held', asked: true, created: false, canRaiseGoalsShare: false });
    session.mockResolvedValue({ isSuperAdmin: false });
    expect((await inbox(request())).status).toBe(403);
    expect((await answer(request())).status).toBe(403);
    session.mockResolvedValue({ isSuperAdmin: true });
    const { requests } = await (await inbox(request())).json();
    const pending = requests.filter((q: { personId: string }) => q.personId === personId);
    expect(pending).toEqual([{ id: expect.any(String), personId, name: null, createdAt: expect.any(String), answered: false, waiting: null }]);
    const { id } = pending[0];
    const body = 'We have seen your question.';
    expect((await answer(request({ id, body: ' ' }))).status).toBe(400);
    const taken = await answer(request({ id, body }));
    expect(taken.status).toBe(200);
    expect(await taken.json()).toEqual({ queued: true, waiting: null, setup: null });
    expect((await answer(request({ id, body }))).status).toBe(409);
    const claim = async () => (await (await replies(request())).json()).replies.filter((r: { id: string }) => r.id === id);
    await prisma.bot.updateMany({ where: { id: botId }, data: { enabled: false } });
    expect(await claim()).toEqual([]);
    await prisma.bot.updateMany({ where: { id: botId }, data: { enabled: true } });
    const expected = [{ id, botId, ownerId: personId, matrixUserId, body, lease: expect.any(String) }];
    const [first] = await claim();
    expect([first]).toEqual(expected);
    expect(await claim()).toEqual([]);
    await prisma.goalShareRequest.updateMany({ where: { id }, data: { claimedAt: new Date(0), claimExpiresAt: new Date(1000) } });
    const [retry] = await claim();
    expect([retry]).toEqual(expected);
    const destination = { ownerId: personId, matrixUserId, lease: retry.lease };
    // The first try's lease is gone: its late confirmation changes nothing, the second try's does
    expect(await (await replies(request({ told: id, ...destination, lease: first.lease, eventId: '$e1:example.test' }))).json()).toEqual({ ok: false });
    expect(await (await replies(request({ check: id, ...destination }))).json()).toEqual({ ok: true });
    expect(await (await replies(request({ told: id, ...destination, eventId: '$e1:example.test' }))).json()).toEqual({ ok: true });
    expect(await claim()).toEqual([]);
    expect(await prisma.goalShareRequest.findUnique({ where: { id } })).toMatchObject({ body: null, toldAt: expect.any(Date) });
  });
});

import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { memberUsage } from '@/lib/meter-usage';
import { askForMore, BrickAskDenied } from '@/lib/meter-requests';
import { requestExtraUsage } from '@/lib/meter-ask';
import { POST as ask } from '@/app/api/bricks/[id]/usage/ask-for-more/route';
import { POST as facts } from '@/app/api/bricks/[id]/usage/facts/route';
import { POST as side } from '@/app/api/bricks/[id]/usage/side-by-side/route';
import { POST as tap } from '@/app/api/me/usage/ask-for-more/route';
import { requireServiceToken } from '@/lib/service-tokens';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => ({ id: 'owner' })) }));
jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@/lib/db', () => ({
  prisma: {
    meterRequest: { deleteMany: jest.fn() },
    bot: { findFirst: jest.fn(), updateMany: jest.fn() },
  },
}));
jest.mock('@/lib/meter-usage', () => ({ memberUsage: jest.fn() }));
jest.mock('@/lib/meter-requests', () => ({ askForMore: jest.fn(), BrickAskDenied: class extends Error {} }));

const inspect = memberUsage as jest.Mock;
const insert = askForMore as jest.Mock;
const erase = prisma.meterRequest.deleteMany as jest.Mock;
const lookup = prisma.bot.findFirst as jest.Mock;
const context = { params: Promise.resolve({ id: 'brick' }) };
const request = (body: object) => new NextRequest('http://localhost/api/test', { method: 'POST', body: JSON.stringify(body) });
const out = { canAskForMore: true, availableMicros: 619286, totalMicros: 1623112 };
const ready = { canAskForMore: false };
const down = { unavailable: true, canAskForMore: true };
const record = { request: { id: 'created-now', createdAt: new Date('2026-12-07T06:03:00Z') }, created: true };

beforeEach(() => {
  jest.clearAllMocks();
  inspect.mockResolvedValue({ computer: out, apps: out });
  insert.mockResolvedValue(record);
  lookup.mockResolvedValue({ ownerId: 'owner' });
});

it.each(['apps', 'computer'] as const)('shares all three %s standings and only returns the receipt', async (category) => {
  const other = category === 'apps' ? 'computer' : 'apps';
  for (const [part, status] of [[undefined, 'not_used_up'], [ready, 'not_used_up'], [down, 'unreadable']] as const) {
    inspect.mockResolvedValueOnce({ [other]: out, [category]: part });
    expect(await requestExtraUsage('owner', category, 'brick')).toEqual({ status });
    expect(insert).not.toHaveBeenCalled();
  }
  const result = await ask(request({ personId: 'signed-in', category }), context);
  expect(await result.json()).toEqual({ status: 'asked', created: true, askedAt: record.request.createdAt.toISOString() });
  expect(inspect).toHaveBeenLastCalledWith('owner');
  expect(insert).toHaveBeenCalledWith('owner', expect.any(Date), category, 'brick');
});

it('removes only its own unanswered insert if extra usage arrived, and leaves existing and unreadable requests alone', async () => {
  inspect.mockResolvedValueOnce({ apps: out }).mockResolvedValueOnce({ apps: ready });
  expect(await requestExtraUsage('owner', 'apps', 'brick')).toEqual({ status: 'not_used_up' });
  expect(erase).toHaveBeenCalledWith({ where: { id: record.request.id, answeredAt: null } });
  inspect.mockResolvedValueOnce({ apps: out }).mockResolvedValueOnce({ apps: down });
  expect(await requestExtraUsage('owner', 'apps', 'brick')).toMatchObject({ status: 'asked' });
  insert.mockResolvedValueOnce({ ...record, created: false });
  expect(await requestExtraUsage('owner', 'computer', 'brick')).toMatchObject({ status: 'asked', created: false });
  expect(erase).toHaveBeenCalledTimes(1);
  expect(inspect).toHaveBeenCalledTimes(5);
});

it.each(['tasks', 'replies'])('rechecks a change from %s to the other shortage after inserting', async (before) => {
  const tasks = { chat: { words: 'plenty' }, goals: { state: 'share_full' } };
  const replies = { chat: { ...out, words: 'out' } };
  const target = before === 'tasks' ? 'replies' : 'tasks';
  inspect.mockResolvedValueOnce(before === 'tasks' ? tasks : replies).mockResolvedValueOnce(before === 'tasks' ? replies : tasks);
  erase.mockResolvedValueOnce({ count: 1 });
  insert.mockResolvedValueOnce(record).mockResolvedValueOnce({ ...record, created: false });
  expect(await requestExtraUsage('owner', 'replies', 'brick')).toMatchObject({ status: 'asked', created: false });
  expect(erase).toHaveBeenCalledWith({ where: { id: record.request.id, answeredAt: null } });
  expect(insert).toHaveBeenLastCalledWith('owner', expect.any(Date), target, 'brick');
});

it('never removes a pre-existing request or rewrites a request answered during a change of category', async () => {
  const tasks = { chat: { words: 'plenty' }, goals: { state: 'share_full' } };
  inspect.mockResolvedValueOnce(tasks).mockResolvedValueOnce({ chat: { ...out, words: 'out' } }).mockResolvedValueOnce(tasks);
  erase.mockResolvedValueOnce({ count: 0 });
  insert.mockResolvedValueOnce(record).mockResolvedValueOnce({ ...record, created: false });
  expect(await requestExtraUsage('owner', 'replies')).toMatchObject({ status: 'asked', created: true });
  expect(await requestExtraUsage('owner', 'replies')).toMatchObject({ status: 'asked', created: false });
  expect(erase).toHaveBeenCalledTimes(1);
  expect(insert).toHaveBeenCalledTimes(2);
});

it('keeps exactly the original tap responses without allowing a tap to attribute itself to a Brick', async () => {
  const first = await tap(request({ askedByBrickId: 'forged' }));
  expect(insert).toHaveBeenCalledWith('owner', expect.any(Date), 'computer', null);
  expect(first.status).toBe(201);
  expect(await first.json()).toEqual({ asked: true, created: true, askedAt: record.request.createdAt.toISOString() });
  insert.mockResolvedValueOnce({ ...record, created: false });
  const second = await tap(request({ category: 'apps' }));
  expect(second.status).toBe(200);
  expect(await second.json()).toEqual({ asked: true, created: false, askedAt: record.request.createdAt.toISOString() });
  inspect.mockResolvedValueOnce({ apps: ready });
  const notUsed = await tap(request({ category: 'apps' }));
  expect(notUsed.status).toBe(409);
  expect(await notUsed.json()).toEqual({ error: 'Instant Apps credit is not used up' });
  inspect.mockResolvedValueOnce({ computer: down });
  const unavailable = await tap(request({}));
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({ error: 'Computer time cannot be read right now, try again in a moment' });
});

it('requires service auth and refuses invented categories, account overrides or client timestamps before lookup', async () => {
  for (const handler of [ask, facts, side]) {
    (requireServiceToken as jest.Mock).mockImplementationOnce(() => { throw new Error('Unauthorized: Invalid service token'); });
    expect((await handler(request({}), context)).status).toBe(401);
  }
  for (const body of [{ category: 'ai' }, { category: 'computer', ownerId: 'other' }, { category: 'apps', amount: 7 }, {}]) {
    expect((await ask(request({ personId: 'signed-in', ...body }), context)).status).toBe(400);
  }
  expect((await side(request({ personId: 'signed-in', action: 'set', toldAt: 'yesterday' }), context)).status).toBe(400);
  expect((await side(request({ personId: 'signed-in', action: 'unset' }), context)).status).toBe(400);
  expect((await facts(request({ personId: 'signed-in', account: 'other' }), context)).status).toBe(400);
  expect(lookup).not.toHaveBeenCalled();
});

it('never returns or logs a failed lookup, a usage error or a configuration change', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const error = new Error('invented-private-label 619286');
    lookup.mockRejectedValueOnce(error);
    expect(await (await side(request({ personId: 'owner', action: 'read' }), context)).json()).toEqual({ status: 'unreadable' });
    inspect.mockRejectedValueOnce(error);
    const call = () => ask(request({ personId: 'owner', category: 'apps' }), context);
    expect(await (await call()).json()).toEqual({ status: 'unreadable' });
    insert.mockRejectedValueOnce(new BrickAskDenied());
    expect(await (await call()).json()).toEqual({ status: 'not_owner' });
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

it('queries only a live, personal, enabled Brick owned by this signed-in game identity', async () => {
  lookup.mockResolvedValueOnce(null);
  expect(await (await ask(request({ personId: 'game-id', category: 'computer' }), context)).json()).toEqual({ status: 'not_owner' });
  expect(lookup).toHaveBeenCalledWith({
    where: { id: 'brick', enabled: true, deletedAt: null, roomId: null, owner: { isGuest: false, uuid: 'game-id' } },
    select: { ownerId: true },
  });
  expect(inspect).not.toHaveBeenCalled();
  expect(insert).not.toHaveBeenCalled();
});

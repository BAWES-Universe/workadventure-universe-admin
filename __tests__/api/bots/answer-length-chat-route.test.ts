import { NextRequest } from 'next/server';
import { POST } from '@/app/api/bots/[id]/answer-length/route';
import { prisma } from '@/lib/db';
import { ownerAskingThrough } from '@/lib/brick-make';
import { requireServiceToken } from '@/lib/service-tokens';

jest.mock('@/lib/db', () => {
  const db = { $queryRaw: jest.fn(), bot: { update: jest.fn() }, $transaction: jest.fn() };
  db.$transaction.mockImplementation((run: (tx: unknown) => unknown) => run(db));
  return { prisma: db };
});
jest.mock('@/lib/brick-make', () => ({ ownerAskingThrough: jest.fn() }));
jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const db = prisma as unknown as { $queryRaw: jest.Mock; bot: { update: jest.Mock } };
const owner = ownerAskingThrough as jest.Mock;

const ask = (body: unknown) =>
  POST(new NextRequest('http://localhost/api/bots/b1/answer-length', { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'b1' }) });

const travel = { topic: 'travel', length: 'full' };

describe('POST /api/bots/:id/answer-length', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (requireServiceToken as jest.Mock).mockImplementation(() => undefined);
    owner.mockResolvedValue('u1');
    db.$queryRaw.mockResolvedValue([{ behavior_config: { moves: 'wander', answerLength: 'match' } }]);
  });

  it('saves what the owner asked for about one subject, keeping the rest', async () => {
    const response = await ask({ userId: 'sara', set: { length: 'full', topic: 'travel' } });
    expect(await response.json()).toEqual({ before: { length: 'match', topics: [] }, after: { length: 'match', topics: [travel] } });
    expect(db.bot.update).toHaveBeenCalledWith({ where: { id: 'b1' }, data: { behaviorConfig: { moves: 'wander', answerLength: 'match', answerTopics: [travel] }, updatedById: 'u1' } });
  });

  it('takes it back only while nothing changed it since', async () => {
    const undo = { from: { length: 'match', topics: [travel] }, to: { length: 'match', topics: [] } };
    db.$queryRaw.mockResolvedValue([{ behavior_config: { answerLength: 'match', answerTopics: [travel] } }]);
    expect(await (await ask({ userId: 'sara', undo })).json()).toEqual({ state: 'undone' });
    expect(db.bot.update).toHaveBeenLastCalledWith({ where: { id: 'b1' }, data: { behaviorConfig: { answerLength: 'match' }, updatedById: 'u1' } });

    db.bot.update.mockClear();
    // The subject the card is about says something else by now
    db.$queryRaw.mockResolvedValue([{ behavior_config: { answerLength: 'match', answerTopics: [{ topic: 'travel', length: 'short' }] } }]);
    expect(await (await ask({ userId: 'sara', undo })).json()).toEqual({ state: 'changed' });
    db.$queryRaw.mockResolvedValue([{ behavior_config: { answerLength: 'match' } }]);
    expect(await (await ask({ userId: 'sara', undo })).json()).toEqual({ state: 'undone' });
    expect(db.bot.update).not.toHaveBeenCalled();
  });

  it('takes back only what its own card changed, so a later wish about another subject stays', async () => {
    const cooking = { topic: 'cooking', length: 'short' };
    db.$queryRaw.mockResolvedValue([{ behavior_config: { answerLength: 'match', answerTopics: [travel, cooking] } }]);
    const undo = { from: { length: 'match', topics: [travel] }, to: { length: 'match', topics: [] } };
    expect(await (await ask({ userId: 'sara', undo })).json()).toEqual({ state: 'undone' });
    expect(db.bot.update).toHaveBeenLastCalledWith({ where: { id: 'b1' }, data: { behaviorConfig: { answerLength: 'match', answerTopics: [cooking] }, updatedById: 'u1' } });
  });

  it('takes back a choice for everything and the subject it dropped, keeping one added since', async () => {
    const health = { topic: 'health', length: 'short' };
    const news = { topic: 'news', length: 'full' };
    db.$queryRaw.mockResolvedValue([{ behavior_config: { answerLength: 'short', answerTopics: [news] } }]);
    const undo = { from: { length: 'short', topics: [] }, to: { length: 'match', topics: [health] } };
    expect(await (await ask({ userId: 'sara', undo })).json()).toEqual({ state: 'undone' });
    expect(db.bot.update).toHaveBeenLastCalledWith({ where: { id: 'b1' }, data: { behaviorConfig: { answerLength: 'match', answerTopics: [news, health] }, updatedById: 'u1' } });
  });

  it('counts a subject in characters, as the bot server does', async () => {
    expect((await ask({ userId: 'sara', set: { length: 'full', topic: '🌍'.repeat(40) } })).status).toBe(200);
    expect((await ask({ userId: 'sara', set: { length: 'full', topic: 'a'.repeat(41) } })).status).toBe(400);
  });

  it('answers as for no Brick to anyone but its owner, and refuses a body it does not know', async () => {
    owner.mockResolvedValue(null);
    expect((await ask({ userId: 'other', set: { length: 'short' } })).status).toBe(404);
    expect((await ask({ userId: 'sara', set: { length: 'long' } })).status).toBe(400);
    expect((await ask({ userId: 'sara', set: { length: 'short' }, ownerId: 'u2' })).status).toBe(400);
    expect(db.bot.update).not.toHaveBeenCalled();
  });
});

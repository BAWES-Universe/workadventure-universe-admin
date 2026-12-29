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
    const answer = await response.json();
    expect(answer).toEqual({ before: { length: 'match', topics: [] }, after: { length: 'match', topics: [travel] }, change: expect.any(String) });
    expect(db.bot.update).toHaveBeenCalledWith({ where: { id: 'b1' }, data: { behaviorConfig: { moves: 'wander', answerLength: 'match', answerTopics: [travel], answerChanges: [['travel', answer.change]] }, updatedById: 'u1' } });
  });

  it('tells an older card with the same words that it was changed since', async () => {
    let config: Record<string, unknown> = { answerLength: 'match' };
    db.$queryRaw.mockImplementation(async () => [{ behavior_config: config }]);
    db.bot.update.mockImplementation(async ({ data }: { data: { behaviorConfig: Record<string, unknown> } }) => { config = data.behaviorConfig; });
    const say = async (length: string) => (await ask({ userId: 'sara', set: { length } })).json();
    const takeBack = async (card: { before: unknown; after: unknown; change?: string }) => (await ask({ userId: 'sara', undo: { from: card.after, to: card.before, change: card.change } })).json();
    const older = await say('short');
    await say('match');
    const newer = await say('short');
    expect(older.after).toEqual(newer.after);
    expect(await takeBack(older)).toEqual({ state: 'changed' });
    expect(config.answerLength).toBe('short');
    expect(await takeBack(newer)).toEqual({ state: 'undone' });
    expect(config.answerLength).toBe('match');
    // A second tap on the same card
    expect(await takeBack(newer)).toEqual({ state: 'undone' });
    db.bot.update.mockReset();
  });

  it('does not let an older card undo a wish that was asked for again', async () => {
    let config: Record<string, unknown> = { answerLength: 'match' };
    db.$queryRaw.mockImplementation(async () => [{ behavior_config: config }]);
    db.bot.update.mockImplementation(async ({ data }: { data: { behaviorConfig: Record<string, unknown> } }) => { config = data.behaviorConfig; });
    const first = await (await ask({ userId: 'sara', set: { length: 'short' } })).json();
    const again = await (await ask({ userId: 'sara', set: { length: 'short' } })).json();
    expect(again).toEqual({ before: { length: 'short', topics: [] }, after: { length: 'short', topics: [] } });
    expect(await (await ask({ userId: 'sara', undo: { from: first.after, to: first.before, change: first.change } })).json()).toEqual({ state: 'changed' });
    expect(config.answerLength).toBe('short');
    db.bot.update.mockReset();
  });

  it('keeps a receipt of a named save: asked again it answers the same, and it is read without writing', async () => {
    let config: Record<string, unknown> = { answerLength: 'match' };
    db.$queryRaw.mockImplementation(async () => [{ behavior_config: config }]);
    db.bot.update.mockImplementation(async ({ data }: { data: { behaviorConfig: Record<string, unknown> } }) => { config = data.behaviorConfig; });
    const set = { userId: 'sara', set: { length: 'full', topic: 'travel' }, ref: 'save-1' };
    const first = await (await ask(set)).json();
    const receipt = { length: 'full', topic: 'travel', before: first.before, after: first.after, change: first.change };
    db.bot.update.mockClear();
    expect(await (await ask({ userId: 'sara', receiptOf: 'save-1' })).json()).toEqual({ receipt });
    expect(await (await ask(set)).json()).toEqual(first);
    expect(await (await ask({ userId: 'sara', receiptOf: 'save-2' })).json()).toEqual({ receipt: null });
    expect(db.bot.update).not.toHaveBeenCalled();
    // A day later it is gone
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 24 * 60 * 60 * 1000 + 1);
    expect(await (await ask({ userId: 'sara', receiptOf: 'save-1' })).json()).toEqual({ receipt: null });
    jest.restoreAllMocks();
    db.bot.update.mockReset();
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

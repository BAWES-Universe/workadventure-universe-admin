import { NextRequest } from 'next/server';
import { PUT } from '@/app/api/bots/[id]/route';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { checkAiProviderRef, checkBotModel } from '@/lib/ai-provider-ref';
import { clearBotRunsOnNotices } from '@/lib/notices';

/** A bot's own model on its maker's key is saved with the bot (#575), and belongs to that one key. */

jest.mock('@/lib/db', () => {
  const prisma = {
    bot: { findUnique: jest.fn(), update: jest.fn() },
    user: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn() },
    // The save holds the bot's row while it writes it
    $queryRaw: jest.fn(async () => []),
    $transaction: jest.fn(async (run: (tx: unknown) => unknown): Promise<unknown> => run(prisma)),
  };
  return { prisma };
});
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@/lib/auth', () => ({ requireAuth: jest.fn() }));
jest.mock('@/lib/bot-permissions', () => ({ canManageBots: jest.fn(async () => true), canManageThisBot: jest.fn(async () => true) }));
jest.mock('@/lib/oidc', () => ({ validateAccessToken: jest.fn(async () => null) }));
jest.mock('@/lib/notices', () => ({ clearBotRunsOnNotices: jest.fn(async () => undefined) }));
jest.mock('@/lib/ai-provider-ref', () => ({ checkAiProviderRef: jest.fn(async () => null), checkBotModel: jest.fn(async () => null) }));

const stored = { id: 'bot-1', roomId: 'room-123', behaviorConfig: {}, aiProviderRef: 'key-1', aiModel: 'claude-sonnet-5-5', createdById: 'maker' };

function save(body: Record<string, unknown>) {
  return PUT(
    new NextRequest('http://localhost:3333/api/bots/bot-1', {
      method: 'PUT',
      headers: { Authorization: `Bearer orb_sess_v2_${'a'.repeat(64)}` },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: 'bot-1' }) }
  );
}

const saved = () => (prisma.bot.update as jest.Mock).mock.calls[0][0].data;

beforeEach(() => {
  jest.clearAllMocks();
  (getSessionUser as jest.Mock).mockResolvedValue({ id: 'maker', email: 'maker@example.com' });
  (prisma.bot.findUnique as jest.Mock).mockResolvedValue(stored);
  (prisma.bot.update as jest.Mock).mockImplementation(async ({ data }: { data: object }) => ({ ...stored, ...data }));
});

describe('PUT /api/bots/:id with aiModel', () => {
  it('saves the model picked on the key the bot is on, and says it back', async () => {
    const response = await save({ aiModel: 'claude-haiku-5-5' });
    expect(response.status).toBe(200);
    expect(checkBotModel).toHaveBeenCalledWith('claude-haiku-5-5', { ref: 'key-1', currentRef: 'key-1', currentModel: 'claude-sonnet-5-5', actorId: 'maker', makerId: 'maker', roomId: 'room-123', botId: 'bot-1' });
    expect(saved().aiModel).toBe('claude-haiku-5-5');
    expect((await response.json()).aiModel).toBe('claude-haiku-5-5');
  });

  it('checks the model against the key the bot moves to in the same save', async () => {
    await save({ aiProviderRef: 'key-2', aiModel: 'gpt-5-mini' });
    expect(checkBotModel).toHaveBeenCalledWith('gpt-5-mini', expect.objectContaining({ ref: 'key-2', currentRef: 'key-1' }));
    expect(saved()).toMatchObject({ aiProviderRef: 'key-2', aiModel: 'gpt-5-mini' });
  });

  it('forgets the model when the bot moves to another key, or off keys, without one', async () => {
    await save({ aiProviderRef: 'universe-ai' });
    expect(saved()).toMatchObject({ aiProviderRef: 'universe-ai', aiModel: null });
  });

  it('keeps the model on a save that leaves the key and the model out', async () => {
    await save({ name: 'Guide' });
    expect(saved()).not.toHaveProperty('aiModel');
    await save({ aiProviderRef: 'key-1', name: 'Guide' });
    expect((prisma.bot.update as jest.Mock).mock.calls[1][0].data).not.toHaveProperty('aiModel');
  });

  it('refuses a model the check refuses, and saves nothing', async () => {
    (checkBotModel as jest.Mock).mockResolvedValueOnce('That model isn’t on this key’s list. Pick one it has.');
    const response = await save({ aiModel: 'gpt-5' });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('That model isn’t on this key’s list. Pick one it has.');
    expect(prisma.bot.update).not.toHaveBeenCalled();
    expect(checkAiProviderRef).not.toHaveBeenCalled();
  });

  it('refuses an empty or overlong model name', async () => {
    expect((await save({ aiModel: '' })).status).toBe(400);
    expect((await save({ aiModel: 'x'.repeat(256) })).status).toBe(400);
  });
});

describe('PUT /api/bots/:id and the notices about where the bot runs (#643)', () => {
  it('hides them when the save moves the bot to another key or to Universe AI', async () => {
    await save({ aiProviderRef: 'universe-ai' });
    expect(clearBotRunsOnNotices).toHaveBeenCalledWith('bot-1');
  });

  it('hides them when the save picks another model on the same key', async () => {
    await save({ aiModel: 'claude-haiku-5-5' });
    expect(clearBotRunsOnNotices).toHaveBeenCalledWith('bot-1');
  });

  it('leaves them when what the bot runs on is unchanged, or not in the save', async () => {
    await save({ name: 'Guide' });
    await save({ aiProviderRef: 'key-1', aiModel: 'claude-sonnet-5-5', name: 'Guide' });
    expect(clearBotRunsOnNotices).not.toHaveBeenCalled();
  });
});

describe('PUT /api/bots/:id and how much the bot says', () => {
  it('saves one of the three answers, with the rest of the config as sent', async () => {
    const response = await save({ behaviorConfig: { moves: 'route', answerLength: 'short' } });
    expect(response.status).toBe(200);
    expect(saved().behaviorConfig).toMatchObject({ moves: 'route', answerLength: 'short' });
  });

  it('keeps the saved answer when a save leaves it out', async () => {
    (prisma.bot.findUnique as jest.Mock).mockResolvedValue({ ...stored, behaviorConfig: { answerLength: 'full' } });
    await save({ behaviorConfig: { moves: 'wander' } });
    expect(saved().behaviorConfig).toMatchObject({ moves: 'wander', answerLength: 'full' });
  });

  it.each(['any', 'full'])('renames a bot when the older screen sends "any" back, leaving the saved %j', async (answerLength) => {
    (prisma.bot.findUnique as jest.Mock).mockResolvedValue({ ...stored, behaviorConfig: { answerLength } });
    const response = await save({ name: 'Renamed', behaviorConfig: { moves: 'wander', answerLength: 'any' } });
    expect(response.status).toBe(200);
    expect(saved()).toMatchObject({ name: 'Renamed', behaviorConfig: { moves: 'wander', answerLength } });
  });

  it.each(['loud', '', null, 3, ['short']])('refuses %j and leaves the bot as it was', async (answerLength) => {
    const response = await save({ name: 'Guide', behaviorConfig: { answerLength } });
    expect(response.status).toBe(400);
    expect(prisma.bot.update).not.toHaveBeenCalled();
  });
});

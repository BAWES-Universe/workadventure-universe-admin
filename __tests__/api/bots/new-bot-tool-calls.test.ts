import { NextRequest } from 'next/server';
import { POST } from '@/app/api/bots/configuration/route';
import { POST as CREATE } from '@/app/api/bots/route';
import { startWithToolCallsOn } from '@/lib/bot-tool-call-default';
import { prisma } from '@/lib/db';

jest.mock('@/lib/db', () => {
  const prisma: Record<string, unknown> = {
    bot: { create: jest.fn(), update: jest.fn(), findUnique: jest.fn() },
    room: { findUnique: jest.fn() },
    user: { findFirst: jest.fn(), create: jest.fn() },
    botsAiProvider: { findUnique: jest.fn() },
    // A save that names a room holds the Brick while it is written
    $queryRaw: jest.fn(async () => []),
    $transaction: jest.fn(async (run: (tx: unknown) => unknown): Promise<unknown> => run(prisma)),
  };
  return { prisma };
});
jest.mock('@/lib/notices', () => ({ clearBotRunsOnNotices: jest.fn(async () => undefined) }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@/lib/auth', () => ({ requireAuth: jest.fn() }));
jest.mock('@/lib/bot-permissions', () => ({
  canManageBots: jest.fn(async () => true),
  canManageThisBot: jest.fn(async () => true),
}));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: jest.fn(() => true) }));
jest.mock('@/lib/oidc', () => ({ validateAccessToken: jest.fn(async () => null) }));
jest.mock('@/lib/bot-config-helpers', () => ({
  resolveRoomIdFromPlayUri: jest.fn(async () => 'room-123'),
  transformBotToServerFormat: jest.fn(async (bot: unknown) => bot),
}));

function create(behaviorConfig?: Record<string, unknown>) {
  return POST(
    new NextRequest('http://localhost:3333/api/bots/configuration', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-admin-token' },
      body: JSON.stringify({
        name: 'Test Bot',
        roomUrl: 'https://play.bawes.net/~/room/test',
        behaviorType: 'idle',
        ...(behaviorConfig ? { behaviorConfig } : {}),
      }),
    })
  );
}

describe('a new bot starts with "Show tool calls" on', () => {
  beforeAll(() => {
    process.env.ADMIN_API_TOKEN = 'test-admin-token';
  });

  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.bot.create as jest.Mock).mockResolvedValue({ id: 'bot-1', name: 'Test Bot' });
    (prisma.bot.update as jest.Mock).mockResolvedValue({ id: 'bot-1', name: 'Test Bot' });
    (prisma.bot.findUnique as jest.Mock).mockResolvedValue({ behaviorConfig: null });
  });

  it('turns it on when the caller does not say', () => {
    expect(startWithToolCallsOn({ moves: 'route' })).toEqual({ moves: 'route', showToolCalls: true });
  });

  it('lets an explicit false or true from the caller win', () => {
    expect(startWithToolCallsOn({ showToolCalls: false })).toEqual({ showToolCalls: false });
    expect(startWithToolCallsOn({ showToolCalls: true })).toEqual({ showToolCalls: true });
  });

  it('saves it on for a bot created without it', async () => {
    expect((await create()).status).toBe(201);
    expect((prisma.bot.create as jest.Mock).mock.calls[0][0].data.behaviorConfig.showToolCalls).toBe(true);
  });

  it('keeps an explicit off on a created bot', async () => {
    await create({ showToolCalls: false });
    expect((prisma.bot.create as jest.Mock).mock.calls[0][0].data.behaviorConfig.showToolCalls).toBe(false);
  });

  it('does not turn it on for a bot that already exists', async () => {
    (prisma.bot.findUnique as jest.Mock).mockResolvedValue({ behaviorConfig: { moves: 'route' } });
    const response = await POST(
      new NextRequest('http://localhost:3333/api/bots/configuration', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-admin-token' },
        body: JSON.stringify({
          botId: '00000000-0000-4000-8000-000000000001',
          name: 'Test Bot',
          roomUrl: 'https://play.bawes.net/~/room/test',
          behaviorType: 'idle',
        }),
      })
    );
    expect(response.status).toBe(200);
    expect(prisma.bot.create).not.toHaveBeenCalled();
    expect((prisma.bot.update as jest.Mock).mock.calls[0][0].data.behaviorConfig).not.toHaveProperty('showToolCalls');
  });
});

describe('the other room bot saves and how much the bot says', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('the configuration save renames a bot that sends "any" back, and leaves what is saved', async () => {
    (prisma.bot.update as jest.Mock).mockResolvedValue({ id: 'bot-1', name: 'Renamed' });
    (prisma.bot.findUnique as jest.Mock).mockResolvedValue({ behaviorConfig: { answerLength: 'any' } });
    const response = await POST(
      new NextRequest('http://localhost:3333/api/bots/configuration', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-admin-token' },
        body: JSON.stringify({ botId: '00000000-0000-4000-8000-000000000001', name: 'Renamed', roomUrl: 'https://play.bawes.net/~/room/test', behaviorType: 'idle', behaviorConfig: { answerLength: 'any' } }),
      })
    );
    expect(response.status).toBe(200);
    expect((prisma.bot.update as jest.Mock).mock.calls[0][0].data).toMatchObject({ name: 'Renamed', behaviorConfig: { answerLength: 'any' } });
  });

  it('a create with "any" starts like one that does not say', async () => {
    (prisma.room.findUnique as jest.Mock).mockResolvedValue({ id: '00000000-0000-4000-8000-000000000002', worldId: 'w1', world: { universeId: 'u1' } });
    (prisma.bot.create as jest.Mock).mockResolvedValue({ id: 'bot-1', name: 'Test Bot' });
    const response = await CREATE(
      new NextRequest('http://localhost:3333/api/bots', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-admin-token' },
        body: JSON.stringify({ roomId: '00000000-0000-4000-8000-000000000002', name: 'Test Bot', behaviorType: 'idle', behaviorConfig: { answerLength: 'any' } }),
      })
    );
    expect(response.status).toBe(201);
    expect((prisma.bot.create as jest.Mock).mock.calls[0][0].data.behaviorConfig.answerLength).toBe('match');
  });

  it('the configuration save refuses any other answer and writes nothing', async () => {
    const response = await create({ answerLength: 'loud' });
    expect(response.status).toBe(400);
    expect(prisma.bot.create).not.toHaveBeenCalled();
    expect(prisma.bot.update).not.toHaveBeenCalled();
  });

  it('the create refuses any other answer and writes nothing', async () => {
    const response = await CREATE(
      new NextRequest('http://localhost:3333/api/bots', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-admin-token' },
        body: JSON.stringify({ roomId: 'room-123', name: 'Test Bot', behaviorType: 'idle', behaviorConfig: { answerLength: 'loud' } }),
      })
    );
    expect(response.status).toBe(400);
    expect((await response.json()).details[0].path).toEqual(['behaviorConfig', 'answerLength']);
    expect(prisma.bot.create).not.toHaveBeenCalled();
  });
});

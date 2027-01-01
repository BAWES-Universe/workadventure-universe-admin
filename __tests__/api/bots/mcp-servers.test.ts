import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/bots/[id]/mcp-servers/route';
import { PATCH, DELETE } from '@/app/api/bots/[id]/mcp-servers/[serverId]/route';
import { prisma } from '@/lib/db';
import * as authSession from '@/lib/auth-session';
import * as superAdmin from '@/lib/super-admin';
import * as encryption from '@/lib/encryption';
import { markToolReconnected, syncToolSignInNotices } from '@/lib/tool-signin';

// Mock Prisma
jest.mock('@/lib/db', () => {
  const mockBotMcpServer = {
    findMany: jest.fn(),
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    delete: jest.fn(),
    count: jest.fn(),
  };
  const mockBot = {
    findUnique: jest.fn(),
  };
  const mockUser = {
    findUnique: jest.fn(),
  };
  const mockRoom = {
    findUnique: jest.fn(),
  };
  const mockWorldMember = {
    findFirst: jest.fn(),
  };
  const mockRole = {
    findUnique: jest.fn(),
  };
  const mockUniverseMember = {
    findUnique: jest.fn(),
  };
  // No per-bot rules (#427): the room's Manage bots decides, as before
  const mockBotAccessRule = {
    findMany: jest.fn(async () => []),
  };
  return {
    prisma: {
      $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb({
        botMcpServer: mockBotMcpServer,
        bot: mockBot,
        user: mockUser,
        // The server's limits are read inside it: nothing saved, so the recommended ones
        appSetting: { findUnique: jest.fn(async () => null) },
        // Holding the bot's row while its apps are counted
        $queryRaw: jest.fn(async () => []),
      })),
      bot: mockBot,
      user: mockUser,
      room: mockRoom,
      worldMember: mockWorldMember,
      role: mockRole,
      universeMember: mockUniverseMember,
      botMcpServer: mockBotMcpServer,
      botAccessRule: mockBotAccessRule,
      // No saved limits: the app limit is five
      appSetting: { findUnique: jest.fn(async () => null) },
    },
  };
});

// Mock auth session
jest.mock('@/lib/tool-signin', () => ({ markToolReconnected: jest.fn(), syncToolSignInNotices: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({
  getSessionUser: jest.fn(),
}));

// Mock super admin
jest.mock('@/lib/super-admin', () => ({
  isSuperAdmin: jest.fn(),
}));

// Mock encryption
jest.mock('@/lib/encryption', () => ({
  encryptApiKey: jest.fn((key: string) => `encrypted:${key}`),
  decryptApiKey: jest.fn((key: string) => key.replace('encrypted:', '')),
}));

const MOCK_BOT_ID = 'bot-123';
const MOCK_USER_ID = 'user-456';
const MOCK_SERVER_ID = 'server-789';
const MOCK_ROOM_ID = 'room-1';
const MOCK_WORLD_ID = 'world-1';
const MOCK_UNIVERSE_ID = 'universe-1';

function givenManageBots(has: boolean) {
  (prisma.universeMember.findUnique as jest.Mock).mockResolvedValue(
    has
      ? {
          allWorlds: true,
          worldIds: [],
          roles: [{ allWorlds: true, worldIds: [], role: { key: 'bot-keeper', position: 20, permissions: BigInt(1) << BigInt(13) } }],
        }
      : null,
  );
}

describe('/api/bots/[id]/mcp-servers', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    // Default auth: getSessionUser returns the mock user
    (authSession.getSessionUser as jest.Mock).mockResolvedValue({
      id: MOCK_USER_ID,
      uuid: MOCK_USER_ID,
      email: 'test@example.com',
      name: 'Test User',
      tags: [],
      isSuperAdmin: false,
    });
    (superAdmin.isSuperAdmin as jest.Mock).mockReturnValue(false);

    // Default bot lookup: owned by MOCK_USER_ID
    (prisma.bot.findUnique as jest.Mock).mockImplementation(({ where }: { where: { id: string } }) => {
      if (where.id === MOCK_BOT_ID) {
        return Promise.resolve({ id: MOCK_BOT_ID, createdById: MOCK_USER_ID, roomId: MOCK_ROOM_ID });
      }
      return Promise.resolve(null);
    });

    // Default user lookup
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({ id: MOCK_USER_ID, email: 'test@example.com' });

    // Default room: in a universe someone else owns, and the user isn't an admin or editor of its world
    (prisma.room.findUnique as jest.Mock).mockResolvedValue({
      id: MOCK_ROOM_ID,
      worldId: MOCK_WORLD_ID,
      world: { id: MOCK_WORLD_ID, universeId: MOCK_UNIVERSE_ID, universe: { ownerId: 'universe-owner' } },
    });
    (prisma.worldMember.findFirst as jest.Mock).mockResolvedValue(null);
    // No built-in permissions. The user holds a custom role with Manage bots (the bot's creator gets no way in of their
    // own); tests about who is refused take the role away
    (prisma.role.findUnique as jest.Mock).mockResolvedValue(null);
    givenManageBots(true);
  });

  describe('GET', () => {
    it('should return list of MCP servers for a bot', async () => {
      const mockServers = [
        {
          id: 'srv-1',
          botId: MOCK_BOT_ID,
          name: 'Test Server',
          serverUrl: 'https://example.com/mcp',
          authType: 'none',
          enabled: true,
          createdAt: new Date('2025-01-01'),
          updatedAt: new Date('2025-01-01'),
        },
      ];

      (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue(mockServers);

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`);
      const response = await GET(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data).toHaveLength(1);
      expect(data[0].name).toBe('Test Server');
      expect(data[0].serverUrl).toBe('https://example.com/mcp');
      // authConfig should NOT be in response
      expect(data[0].authConfig).toBeUndefined();
    });

    it('keeps a successful Test through renewal and reconnectedAt changes, then drops it on a new sign-in', async () => {
      const url = `http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`;
      const server = { id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, serverUrl: 'https://example.com/mcp', authType: 'oauth', enabled: true };
      async function read(signedInAt: number, token: string, previous?: string) {
        (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([{
          ...server, authConfig: 'encrypted:' + JSON.stringify({ accessToken: token, signedInAt }),
          reconnectedAt: previous ? new Date(2000) : null, lastTestedAt: new Date(2000),
          lastTestResult: { testRevision: previous, success: true, check: 'accepted' },
        }]);
        const response = await GET(new NextRequest(url), { params: Promise.resolve({ id: MOCK_BOT_ID }) });
        return (await response.json())[0];
      }
      const first = await read(1000, 'old');
      expect(first.testRevision).toEqual(expect.any(String));
      const renewed = await read(1000, 'renewed', first.testRevision);
      expect(renewed.testRevision).toBe(first.testRevision);
      expect(renewed.lastTestResult.check).toBe('accepted');
      const replaced = await read(1001, 'other', first.testRevision);
      expect(replaced.testRevision).not.toBe(first.testRevision);
      expect(replaced.lastTestResult).toBeNull();
      expect(replaced.lastTestedAt).toBeNull();
    });

    it('returns what the bot server saw when it really used each server, with no Test needed (game #1819)', async () => {
      const base = { botId: MOCK_BOT_ID, serverUrl: 'https://example.com/mcp', authType: 'none', enabled: true, createdAt: new Date('2025-01-01'), updatedAt: new Date('2025-01-01') };
      const lost = new Date('2026-11-05T09:54:00.000Z');
      (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([
        { ...base, id: 'down', name: 'Tavily', signInLostAt: lost, signInLostStatus: 401, noAnswerAt: null, reconnectedAt: null },
        { ...base, id: 'quiet', name: 'Attio', signInLostAt: null, signInLostStatus: null, noAnswerAt: lost, reconnectedAt: null },
        { ...base, id: 'fine', name: 'Notion', signInLostAt: null, signInLostStatus: null, noAnswerAt: null, reconnectedAt: lost },
      ]);
      const response = await GET(new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`), { params: Promise.resolve({ id: MOCK_BOT_ID }) });
      const data = await response.json();
      expect(data.map((row: Record<string, unknown>) => [row.id, row.signInLostAt, row.signInLostStatus, row.noAnswerAt, row.reconnectedAt])).toEqual([
        ['down', lost.toISOString(), 401, null, null],
        ['quiet', null, null, lost.toISOString(), null],
        ['fine', null, null, null, lost.toISOString()],
      ]);
    });

    it('says Not checked yet for a server that existed before its tools were checked (#738)', async () => {
      const base = { botId: MOCK_BOT_ID, serverUrl: 'https://example.com/mcp', authType: 'none', enabled: true, createdAt: new Date('2025-01-01'), updatedAt: new Date('2025-01-01') };
      (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([
        { ...base, id: 'old', name: 'Old', legacyText: true, policyRevision: 1 },
        { ...base, id: 'new', name: 'New', legacyText: false, policyRevision: 3 },
      ]);
      const response = await GET(new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`), { params: Promise.resolve({ id: MOCK_BOT_ID }) });
      const data = await response.json();
      expect(data.map((row: { id: string; notCheckedYet: boolean; policyRevision: number }) => [row.id, row.notCheckedYet, row.policyRevision])).toEqual([
        ['old', true, 1],
        ['new', false, 3],
      ]);
    });

    it('reports a non-refreshable expired token as needing reconnection, with no stored marker', async () => {
      // A panel read never refreshes, so nothing has written the marker yet. Deriving state
      // from the stored marker alone showed this connection as "Connected" and hid the
      // Reconnect action until a bot poll or Test run happened to write it (#190 review).
      (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([
        {
          id: 'srv-oauth-dead',
          botId: MOCK_BOT_ID,
          name: 'OAuth Server',
          serverUrl: 'https://provider.example.com/mcp',
          authType: 'oauth',
          authConfig: `encrypted:${JSON.stringify({
            clientId: 'client-1',
            tokenUrl: 'https://provider.example.com/token',
            accessToken: 'expired-token',
            refreshToken: null,
            expiresAt: Math.floor(Date.now() / 1000) - 3600,
          })}`,
          enabled: true,
          createdAt: new Date('2025-01-01'),
          updatedAt: new Date('2025-01-01'),
        },
      ]);

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`);
      const response = await GET(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data[0].oauthConnected).toBe(false);
      expect(data[0].oauthReconnectRequired).toBe(true);
      expect(data[0].oauthReconnectReason).toContain('cannot be renewed automatically');
    });

    it('still reports an expired but refreshable token as connected', async () => {
      // The bot path renews this one on demand, so the panel should not demand a human.
      (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([
        {
          id: 'srv-oauth-live',
          botId: MOCK_BOT_ID,
          name: 'OAuth Server',
          serverUrl: 'https://provider.example.com/mcp',
          authType: 'oauth',
          authConfig: `encrypted:${JSON.stringify({
            clientId: 'client-1',
            tokenUrl: 'https://provider.example.com/token',
            accessToken: 'expired-token',
            refreshToken: 'refresh-1',
            expiresAt: Math.floor(Date.now() / 1000) - 3600,
          })}`,
          enabled: true,
          createdAt: new Date('2025-01-01'),
          updatedAt: new Date('2025-01-01'),
        },
      ]);

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`);
      const response = await GET(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data[0].oauthConnected).toBe(true);
      expect(data[0].oauthReconnectRequired).toBe(false);
    });

    it('keeps a live connection reported when its stored expiry is out of range', async () => {
      (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([
        {
          id: 'srv-oauth',
          botId: MOCK_BOT_ID,
          name: 'OAuth Server',
          serverUrl: 'https://example.com/mcp',
          authType: 'oauth',
          // Finite, but not a representable Date: toISOString() throws on it, and the
          // surrounding catch swallowed that while oauthConnected stayed true — so the
          // connection was reported as live with no expiry at all.
          authConfig: 'encrypted:{"accessToken":"tok-1","expiresAt":1e20}',
          enabled: true,
          createdAt: new Date('2025-01-01'),
          updatedAt: new Date('2025-01-01'),
        },
      ]);

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`);
      const response = await GET(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data[0].oauthConnected).toBe(true);
      expect(data[0].oauthExpiresAt).toBeNull();
    });

    it('still reports a representable stored expiry as an ISO timestamp', async () => {
      (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([
        {
          id: 'srv-oauth',
          botId: MOCK_BOT_ID,
          name: 'OAuth Server',
          serverUrl: 'https://example.com/mcp',
          authType: 'oauth',
          authConfig: 'encrypted:{"accessToken":"tok-1","expiresAt":1700000000}',
          enabled: true,
          createdAt: new Date('2025-01-01'),
          updatedAt: new Date('2025-01-01'),
        },
      ]);

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`);
      const response = await GET(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });
      const data = await response.json();

      expect(data[0].oauthExpiresAt).toBe('2023-11-14T22:13:20.000Z');
    });

    it('should answer as if the bot did not exist when the user is not owner or super admin', async () => {
      givenManageBots(false);
      (prisma.bot.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_BOT_ID,
        createdById: 'some-other-user',
        roomId: MOCK_ROOM_ID,
      });

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`);
      const response = await GET(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });

      expect(response.status).toBe(404);
    });

    it('should return 404 if bot not found', async () => {
      (prisma.bot.findUnique as jest.Mock).mockResolvedValue(null);

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`);
      const response = await GET(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });

      expect(response.status).toBe(404);
    });
  });

  describe('POST', () => {
    it('should create an MCP server and return 201', async () => {
      (prisma.botMcpServer.count as jest.Mock).mockResolvedValue(0);
      (prisma.botMcpServer.create as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID,
        botId: MOCK_BOT_ID,
        name: 'New Server',
        serverUrl: 'https://example.com/mcp',
        authType: 'none',
        authConfig: null,
        headers: null,
        enabled: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'New Server',
          serverUrl: 'https://example.com/mcp',
          authType: 'none',
        }),
      });

      const response = await POST(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });
      const data = await response.json();

      expect(response.status).toBe(201);
      expect(data.id).toBe(MOCK_SERVER_ID);
      expect(data.name).toBe('New Server');
      // Who connected it is kept from the start, so a lost sign-in reaches them (game #1819)
      expect(prisma.botMcpServer.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ connectedById: MOCK_USER_ID }) })
      );
    });

    it('should encrypt authConfig when creating', async () => {
      (prisma.botMcpServer.count as jest.Mock).mockResolvedValue(0);
      (prisma.botMcpServer.create as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID,
        botId: MOCK_BOT_ID,
        name: 'Server With Auth',
        serverUrl: 'https://example.com/mcp',
        authType: 'bearer',
        authConfig: 'encrypted:my-api-key',
        headers: null,
        enabled: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Server With Auth',
          serverUrl: 'https://example.com/mcp',
          authType: 'bearer',
          authConfig: 'my-api-key',
        }),
      });

      await POST(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });

      // Verify encryption was called
      expect(encryption.encryptApiKey).toHaveBeenCalledWith('my-api-key');
      // Verify prisma create received encrypted value
      expect(prisma.botMcpServer.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            authConfig: 'encrypted:my-api-key',
          }),
        })
      );
    });

    it('should reject >5 servers with 422', async () => {
      (prisma.botMcpServer.count as jest.Mock).mockResolvedValue(5);

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Extra Server',
          serverUrl: 'https://example.com/mcp',
          authType: 'none',
        }),
      });

      const response = await POST(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });
      const data = await response.json();

      expect(response.status).toBe(422);
      expect(data.error).toContain('Maximum of 5');
    });

    it.each(['https://[fd00::1]/mcp', 'https://[fe80::1]/mcp', 'https://[::]/mcp', 'https://foo.internal/mcp', 'https://[::ffff:7f00:1]/mcp'])(
      'refuses to save a server at %s, which the old copy of the check let through (#196)',
      async (serverUrl) => {
        (prisma.botMcpServer.count as jest.Mock).mockResolvedValue(0);
        const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Inside', serverUrl, authType: 'none' }),
        });
        const response = await POST(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });
        expect(response.status).toBe(400);
        expect(prisma.botMcpServer.create).not.toHaveBeenCalled();
      }
    );

    it('names the field when a key has text that cannot be sent, and saves nothing', async () => {
      (prisma.botMcpServer.count as jest.Mock).mockResolvedValue(0);
      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Exa', serverUrl: 'https://mcp.exa.ai/mcp', authType: 'api-key', authConfig: 'abc \u2014 def' }),
      });

      const response = await POST(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });

      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('The key has an em dash (\u2014), which cannot be sent. Retype it with plain letters, numbers and symbols.');
      expect(prisma.botMcpServer.create).not.toHaveBeenCalled();
    });

    it('still saves a key pasted with a trailing line break (it is trimmed first)', async () => {
      (prisma.botMcpServer.count as jest.Mock).mockResolvedValue(0);
      (prisma.botMcpServer.create as jest.Mock).mockResolvedValue({ id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, name: 'Exa', serverUrl: 'https://mcp.exa.ai/mcp', authType: 'api-key', enabled: true, createdAt: new Date(), updatedAt: new Date() });
      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Exa', serverUrl: 'https://mcp.exa.ai/mcp', authType: 'api-key', authConfig: 'abc123\n' }),
      });

      const response = await POST(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });

      expect(response.status).toBe(201);
      expect(encryption.encryptApiKey).toHaveBeenCalledWith('abc123');
    });

    it('answers 400, not a crash, when the key is not text', async () => {
      (prisma.botMcpServer.count as jest.Mock).mockResolvedValue(0);
      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Exa', serverUrl: 'https://mcp.exa.ai/mcp', authType: 'api-key', authConfig: 12345 }),
      });

      const response = await POST(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });

      expect(response.status).toBe(400);
    });

    it('should return 400 for invalid body (missing name)', async () => {
      (prisma.botMcpServer.count as jest.Mock).mockResolvedValue(0);

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverUrl: 'not-a-url',
          authType: 'invalid',
        }),
      });

      const response = await POST(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });

      expect(response.status).toBe(400);
    });

    it('should create an MCP server with headers', async () => {
      (prisma.botMcpServer.count as jest.Mock).mockResolvedValue(0);
      const mockHeaders = { 'x-posthog-org': 'org-123', 'x-readonly': 'true' };
      (prisma.botMcpServer.create as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID,
        botId: MOCK_BOT_ID,
        name: 'PostHog Server',
        serverUrl: 'https://mcp.posthog.com/mcp',
        authType: 'bearer',
        authConfig: 'encrypted:phx_key',
        headers: mockHeaders,
        enabled: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'PostHog Server',
          serverUrl: 'https://mcp.posthog.com/mcp',
          authType: 'bearer',
          authConfig: 'phx_key',
          headers: mockHeaders,
        }),
      });

      const response = await POST(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });
      const data = await response.json();

      expect(response.status).toBe(201);
      expect(data.headers).toEqual(mockHeaders);
      expect(prisma.botMcpServer.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ headers: mockHeaders }),
        })
      );
    });
  });

  describe('PATCH', () => {
    it('should update an MCP server', async () => {
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID,
        botId: MOCK_BOT_ID,
        name: 'Old Name',
        serverUrl: 'https://old.example.com',
        authType: 'none',
        enabled: true,
      });

      (prisma.botMcpServer.update as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID,
        botId: MOCK_BOT_ID,
        name: 'Updated Name',
        serverUrl: 'https://new.example.com',
        authType: 'bearer',
        enabled: true,
        headers: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Updated Name',
          serverUrl: 'https://new.example.com',
          authType: 'bearer',
          authConfig: 'new-token',
        }),
      });

      const response = await PATCH(request, {
        params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.name).toBe('Updated Name');
    });

    it('names the extra header when its value has text that cannot be sent, and saves nothing', async () => {
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID,
        botId: MOCK_BOT_ID,
        name: 'Server',
        serverUrl: 'https://example.com',
        authType: 'none',
        enabled: true,
      });
      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ headers: { 'X-Note': 'a \u2014 b' } }),
      });

      const response = await PATCH(request, { params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }) });

      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain('extra header \u201cX-Note\u201d');
      expect(prisma.botMcpServer.update).not.toHaveBeenCalled();
    });

    it.each([
      ['a new key', { authConfig: 'new-key' }, 'http://example.com'],
      ['a new address with the key', { serverUrl: 'http://example.org/mcp', authConfig: 'new-key' }, 'https://example.com'],
    ])('does not send %s over an address that is not https', async (_what, body, serverUrl) => {
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, name: 'Server', serverUrl, authType: 'bearer', authConfig: 'encrypted:old', enabled: true,
      });
      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const response = await PATCH(request, { params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }) });
      expect(response.status).toBe(400);
      expect((await response.json()).code).toBe('needs-https');
      expect(prisma.botMcpServer.update).not.toHaveBeenCalled();
    });

    it('counts taking the saved key out as a change: what worked with it is forgotten', async () => {
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, name: 'Server', serverUrl: 'https://example.com', authType: 'bearer', authConfig: 'encrypted:old', enabled: true,
      });
      (prisma.botMcpServer.update as jest.Mock).mockResolvedValue({ id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, createdAt: new Date(), updatedAt: new Date() });
      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ authConfig: null }),
      });
      await PATCH(request, { params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }) });
      expect((prisma.botMcpServer.update as jest.Mock).mock.calls[0][0].data).toMatchObject({ authConfig: null, lastWorkedAt: null, lastTestedAt: null });
      expect(markToolReconnected).toHaveBeenCalledWith(MOCK_SERVER_ID, MOCK_USER_ID);
    });

    it('should re-encrypt authConfig when it changes', async () => {
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID,
        botId: MOCK_BOT_ID,
        name: 'Server',
        serverUrl: 'https://example.com',
        authType: 'bearer',
        enabled: true,
      });

      (prisma.botMcpServer.update as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID,
        botId: MOCK_BOT_ID,
        name: 'Server',
        serverUrl: 'https://example.com',
        authType: 'bearer',
        authConfig: 'encrypted:new-key',
        enabled: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ authConfig: 'new-key' }),
      });

      await PATCH(request, {
        params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }),
      });

      expect(encryption.encryptApiKey).toHaveBeenCalledWith('new-key');
      expect(prisma.botMcpServer.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ authConfig: 'encrypted:new-key' }),
        })
      );
      // A new key is a new connection: who made it is remembered and a lost sign-in clears at once (game #1819)
      expect(markToolReconnected).toHaveBeenCalledWith(MOCK_SERVER_ID, MOCK_USER_ID);
    });

    it('does not call an OAuth settings save a reconnection, even though it carries an authConfig', async () => {
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, name: 'Server', serverUrl: 'https://example.com', authType: 'oauth', authConfig: 'encrypted:{"accessToken":"tok-1"}', enabled: true,
      });
      (prisma.botMcpServer.update as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, name: 'Server', serverUrl: 'https://example.com', authType: 'oauth', enabled: true,
        createdAt: new Date(), updatedAt: new Date(),
      });
      // An OAuth settings save goes through the guarded write: it has to land, or the test proves nothing
      (prisma.botMcpServer.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
      const response = await PATCH(
        new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ authConfig: JSON.stringify({ scopes: 'read write' }) }),
        }),
        { params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }) }
      );
      expect(response.status).toBe(200);
      expect(prisma.botMcpServer.updateMany).toHaveBeenCalled();
      expect(markToolReconnected).not.toHaveBeenCalled();
    });

    it.each([
      ['a new address', { serverUrl: 'https://new.example.com' }],
      ['the sign-in turned off', { authType: 'none' }],
      ['a changed extra header', { headers: { 'x-tenant': 'other' } }],
    ])('calls %s a new connection: what failed was the old one, so a lost sign-in clears at once', async (_name, body) => {
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, name: 'Server', serverUrl: 'https://example.com', authType: 'bearer', enabled: true,
      });
      (prisma.botMcpServer.update as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, name: 'Server', serverUrl: 'https://new.example.com', authType: 'none', enabled: true,
        createdAt: new Date(), updatedAt: new Date(),
      });
      const response = await PATCH(
        new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }) }
      );
      expect(response.status).toBe(200);
      expect(markToolReconnected).toHaveBeenCalledWith(MOCK_SERVER_ID, MOCK_USER_ID);
    });

    it.each([
      ['api-key', 'key'],
      ['bearer', 'access token'],
    ])('asks for the %s again when the address changes, and saves nothing without it', async (authType, word) => {
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, name: 'Server', serverUrl: 'https://example.com/mcp', authType, authConfig: 'encrypted:saved', enabled: true,
      });
      const response = await PATCH(
        new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serverUrl: 'https://elsewhere.example.org/mcp' }),
        }),
        { params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }) }
      );
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe(`The address changed, so paste the ${word} again.`);
      expect(prisma.botMcpServer.update).not.toHaveBeenCalled();
      expect(prisma.botMcpServer.updateMany).not.toHaveBeenCalled();
    });

    it('asks for the extra headers again when the address changes', async () => {
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, name: 'Server', serverUrl: 'https://example.com/mcp', authType: 'none', headers: { 'x-tenant-key': 'k' }, enabled: true,
      });
      const response = await PATCH(
        new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serverUrl: 'https://elsewhere.example.org/mcp' }),
        }),
        { params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }) }
      );
      expect(response.status).toBe(400);
      expect(prisma.botMcpServer.update).not.toHaveBeenCalled();
    });

    it('drops a sign-in’s tokens when the address changes, and keeps the app’s own details', async () => {
      const stored = { clientId: 'c', clientSecret: 's', authorizeUrl: 'https://id.example.com/a', tokenUrl: 'https://id.example.com/t', accessToken: 'at', refreshToken: 'rt' };
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, name: 'Server', serverUrl: 'https://example.com/mcp', authType: 'oauth', authConfig: `encrypted:${JSON.stringify(stored)}`, enabled: true, createdAt: new Date(), updatedAt: new Date(),
      });
      (prisma.botMcpServer.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
      const response = await PATCH(
        new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serverUrl: 'https://elsewhere.example.org/mcp' }),
        }),
        { params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }) }
      );
      expect(response.status).toBe(200);
      const written = (prisma.botMcpServer.updateMany as jest.Mock).mock.calls[0][0].data.authConfig as string;
      expect(JSON.parse(written.replace(/^encrypted:/, ''))).toMatchObject({ clientSecret: 's', accessToken: null, refreshToken: null });
    });

    it('does not carry a client secret to another token address', async () => {
      const stored = { clientId: 'c', clientSecret: 's', authorizeUrl: 'https://id.example.com/a', tokenUrl: 'https://id.example.com/t' };
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, name: 'Server', serverUrl: 'https://example.com/mcp', authType: 'oauth', authConfig: `encrypted:${JSON.stringify(stored)}`, enabled: true, createdAt: new Date(), updatedAt: new Date(),
      });
      (prisma.botMcpServer.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
      await PATCH(
        new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ authConfig: JSON.stringify({ tokenUrl: 'https://elsewhere.example.org/t' }) }),
        }),
        { params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }) }
      );
      const written = (prisma.botMcpServer.updateMany as jest.Mock).mock.calls[0][0].data.authConfig as string;
      expect(JSON.parse(written.replace(/^encrypted:/, '')).clientSecret).toBeNull();
    });

    it('does not call the same address or the same sign-in sent again a reconnection', async () => {
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, name: 'Server', serverUrl: 'https://example.com', authType: 'bearer', enabled: true,
      });
      (prisma.botMcpServer.update as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, name: 'Server', serverUrl: 'https://example.com', authType: 'bearer', enabled: true,
        createdAt: new Date(), updatedAt: new Date(),
      });
      await PATCH(
        new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serverUrl: 'https://example.com', authType: 'bearer' }),
        }),
        { params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }) }
      );
      expect(markToolReconnected).not.toHaveBeenCalled();
    });

    it('does not rewrite the same address written another way, so a renewal under way still finds it', async () => {
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, name: 'Server', serverUrl: 'https://example.com', authType: 'bearer', enabled: true,
      });
      (prisma.botMcpServer.update as jest.Mock).mockResolvedValue({ id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, createdAt: new Date(), updatedAt: new Date() });
      await PATCH(
        new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serverUrl: 'https://EXAMPLE.com:443/' }),
        }),
        { params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }) }
      );
      expect((prisma.botMcpServer.update as jest.Mock).mock.calls[0][0].data).toEqual({});
      expect(markToolReconnected).not.toHaveBeenCalled();
    });

    it('does not call a settings-only save a reconnection', async () => {
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, name: 'Server', serverUrl: 'https://example.com', authType: 'bearer', enabled: true,
      });
      (prisma.botMcpServer.update as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID, botId: MOCK_BOT_ID, name: 'Renamed', serverUrl: 'https://example.com', authType: 'bearer', enabled: true,
        createdAt: new Date(), updatedAt: new Date(),
      });
      await PATCH(
        new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Renamed' }),
        }),
        { params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }) }
      );
      expect(markToolReconnected).not.toHaveBeenCalled();
    });

    it('should update headers on PATCH', async () => {
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID,
        botId: MOCK_BOT_ID,
        name: 'Server',
        serverUrl: 'https://example.com',
        authType: 'none',
        enabled: true,
      });

      const newHeaders = { 'x-custom': 'value', 'x-org': 'abc' };
      (prisma.botMcpServer.update as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID,
        botId: MOCK_BOT_ID,
        name: 'Server',
        serverUrl: 'https://example.com',
        authType: 'none',
        enabled: true,
        headers: newHeaders,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ headers: newHeaders }),
      });

      const response = await PATCH(request, {
        params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.headers).toEqual(newHeaders);
      expect(prisma.botMcpServer.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ headers: newHeaders }),
        })
      );
    });

    it.each(['https://[fd00::1]/mcp', 'https://[fe80::1]/mcp', 'https://foo.internal/mcp'])(
      'refuses to move a server to %s (#196)',
      async (serverUrl) => {
        (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
          id: MOCK_SERVER_ID,
          botId: MOCK_BOT_ID,
          name: 'Old Name',
          serverUrl: 'https://old.example.com',
          authType: 'none',
          enabled: true,
        });
        const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serverUrl }),
        });
        const response = await PATCH(request, { params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }) });
        expect(response.status).toBe(400);
        expect(prisma.botMcpServer.update).not.toHaveBeenCalled();
      }
    );

    it('should return 404 if server not found', async () => {
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue(null);

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' }),
      });

      const response = await PATCH(request, {
        params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }),
      });

      expect(response.status).toBe(404);
    });
  });

  describe('DELETE', () => {
    it('should delete an MCP server and return 204', async () => {
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID,
        botId: MOCK_BOT_ID,
      });

      (prisma.botMcpServer.delete as jest.Mock).mockResolvedValue({ id: MOCK_SERVER_ID });

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
        method: 'DELETE',
      });

      const response = await DELETE(request, {
        params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }),
      });

      expect(response.status).toBe(204);
      expect(prisma.botMcpServer.delete).toHaveBeenCalledWith({
        where: { id: MOCK_SERVER_ID },
      });
      // A sign-in card about the deleted connection goes with it (game #1819)
      expect(syncToolSignInNotices).toHaveBeenCalledWith(MOCK_BOT_ID);
    });

    it('should return 404 if server not found on delete', async () => {
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue(null);

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
        method: 'DELETE',
      });

      const response = await DELETE(request, {
        params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }),
      });

      expect(response.status).toBe(404);
    });

    it('should return 403 if user is not authorized', async () => {
      givenManageBots(false);
      (prisma.bot.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_BOT_ID,
        createdById: 'some-other-user',
        roomId: MOCK_ROOM_ID,
      });

      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID,
        botId: MOCK_BOT_ID,
      });

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
        method: 'DELETE',
      });

      const response = await DELETE(request, {
        params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }),
      });

      expect(response.status).toBe(403);
    });
  });

  describe('Authorization', () => {
    it('should allow super admin access for GET', async () => {
      (prisma.bot.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_BOT_ID,
        createdById: 'other-user',
        roomId: MOCK_ROOM_ID,
      });
      (superAdmin.isSuperAdmin as jest.Mock).mockReturnValue(true);
      (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([]);

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`);
      const response = await GET(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });

      expect(response.status).toBe(200);
    });

    it('refuses the bot\'s own creator once they no longer hold Manage bots', async () => {
      givenManageBots(false);
      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`, { method: 'GET' });
      const response = await GET(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });
      expect(response.status).toBe(404);
    });

    it('lets the universe owner manage the MCP servers of a bot someone else created', async () => {
      (prisma.bot.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_BOT_ID,
        createdById: 'other-user',
        roomId: MOCK_ROOM_ID,
      });
      (prisma.room.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_ROOM_ID,
        worldId: MOCK_WORLD_ID,
        world: { id: MOCK_WORLD_ID, universeId: MOCK_UNIVERSE_ID, universe: { ownerId: MOCK_USER_ID } },
      });
      (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([]);

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`);
      const response = await GET(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });

      expect(response.status).toBe(200);
    });

    it('lets a world admin or editor delete an MCP server of a bot someone else created', async () => {
      (prisma.bot.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_BOT_ID,
        createdById: 'other-user',
        roomId: MOCK_ROOM_ID,
      });
      (prisma.worldMember.findFirst as jest.Mock).mockResolvedValue({ id: 'member-1', tags: ['editor'] });
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_SERVER_ID,
        botId: MOCK_BOT_ID,
      });
      (prisma.botMcpServer.delete as jest.Mock).mockResolvedValue({});

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
        method: 'DELETE',
      });
      const response = await DELETE(request, {
        params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }),
      });

      expect(response.status).toBe(204);
      expect(prisma.worldMember.findFirst).toHaveBeenCalledWith({
        where: { worldId: MOCK_WORLD_ID, userId: MOCK_USER_ID },
        select: { tags: true },
      });
    });

    it('lets a custom role with Manage bots delete an MCP server of a bot someone else created', async () => {
      (prisma.bot.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_BOT_ID,
        createdById: 'other-user',
        roomId: MOCK_ROOM_ID,
      });
      (prisma.universeMember.findUnique as jest.Mock).mockResolvedValue({
        allWorlds: true,
        worldIds: [],
        roles: [
          { allWorlds: true, worldIds: [], role: { key: 'bot-keeper', position: 20, permissions: BigInt(1) << BigInt(13) } },
        ],
      });
      (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({ id: MOCK_SERVER_ID, botId: MOCK_BOT_ID });
      (prisma.botMcpServer.delete as jest.Mock).mockResolvedValue({});

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers/${MOCK_SERVER_ID}`, {
        method: 'DELETE',
      });
      const response = await DELETE(request, {
        params: Promise.resolve({ id: MOCK_BOT_ID, serverId: MOCK_SERVER_ID }),
      });

      expect(response.status).toBe(204);
    });

    it('still refuses someone who is neither a room bot manager nor a super admin', async () => {
      givenManageBots(false);
      (prisma.bot.findUnique as jest.Mock).mockResolvedValue({
        id: MOCK_BOT_ID,
        createdById: 'other-user',
        roomId: MOCK_ROOM_ID,
      });

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`, {
        method: 'POST',
        body: JSON.stringify({ name: 'x', serverUrl: 'https://example.com/mcp' }),
      });
      const response = await POST(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });

      expect(response.status).toBe(403);
      expect(prisma.botMcpServer.create).not.toHaveBeenCalled();
    });

    it('should return 401 when not authenticated', async () => {
      (authSession.getSessionUser as jest.Mock).mockResolvedValue(null);

      const request = new NextRequest(`http://localhost:3333/api/bots/${MOCK_BOT_ID}/mcp-servers`);
      const response = await GET(request, { params: Promise.resolve({ id: MOCK_BOT_ID }) });

      expect(response.status).toBe(401);
    });
  });
});

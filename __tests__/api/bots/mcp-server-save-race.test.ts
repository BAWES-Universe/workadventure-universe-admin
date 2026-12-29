import { NextRequest } from 'next/server';
import { PATCH } from '@/app/api/bots/[id]/mcp-servers/[serverId]/route';
import { prisma } from '@/lib/db';

// Replacing an OAuth configuration requires a fresh, versioned approval. A PATCH must never merge or write tokens.

jest.mock('@/lib/db', () => ({
  prisma: {
    botMcpServer: {
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    bot: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
  },
}));

// These tests are about the routes' own work; who may use them is tested in bot-permissions and mcp-servers
jest.mock('@/lib/bot-permissions', () => ({
  canManageBotMcpServers: jest.fn().mockResolvedValue(true),
}));

jest.mock('@/lib/auth-session', () => ({
  getSessionUser: jest.fn().mockResolvedValue({ id: 'user-1' }),
}));

jest.mock('@/lib/super-admin', () => ({
  isSuperAdmin: jest.fn(() => false),
}));

jest.mock('@/lib/encryption', () => ({
  encryptApiKey: (value: string) => `enc:${value}`,
  decryptApiKey: (value: string) => value.replace(/^enc:/, ''),
}));

const BOT_ID = 'bot-1';
const SERVER_ID = 'server-1';

const enc = (config: Record<string, unknown>) => `enc:${JSON.stringify(config)}`;

const endpoints = {
  clientId: 'client-abc',
  authorizeUrl: 'https://auth.example.com/oauth2/authorize',
  tokenUrl: 'https://auth.example.com/oauth2/token',
};
const storedBefore = enc({ ...endpoints, scopes: 'mcp', accessToken: 'access-old', refreshToken: 'refresh-old', expiresAt: 1 });
// What a concurrent refresh stores while the save is in flight.
const storedAfterRefresh = enc({
  ...endpoints,
  scopes: 'mcp',
  accessToken: 'access-new',
  refreshToken: 'refresh-new',
  expiresAt: 2,
});

const findUnique = prisma.botMcpServer.findUnique as jest.Mock;
const update = prisma.botMcpServer.update as jest.Mock;
const updateMany = prisma.botMcpServer.updateMany as jest.Mock;

const serverRow = (authConfig: string) => ({
  id: SERVER_ID,
  botId: BOT_ID,
  name: 'OAuth Server',
  serverUrl: 'https://mcp.example.com/mcp',
  authType: 'oauth',
  authConfig,
  enabled: true,
  headers: null,
  lastTestedAt: null,
  lastTestResult: null,
  createdAt: new Date('2025-01-01'),
  updatedAt: new Date('2025-01-01'),
});

function save(authConfig: Record<string, unknown>) {
  return PATCH(
    new NextRequest(`http://localhost:3333/api/bots/${BOT_ID}/mcp-servers/${SERVER_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ authConfig: JSON.stringify(authConfig) }),
    }),
    { params: Promise.resolve({ id: BOT_ID, serverId: SERVER_ID }) }
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  (prisma.bot.findUnique as jest.Mock).mockResolvedValue({ id: BOT_ID, createdById: 'user-1' });
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({ email: 'owner@example.com' });
});

describe('saving settings cannot overwrite a concurrent token refresh', () => {
  it.each([
    ['a scope change', { ...endpoints, scopes: 'mcp mcp:write' }],
    ['a provider switch', { ...endpoints, tokenUrl: 'https://other.example/token' }],
    ['an old token pair', JSON.parse(storedBefore.slice(4))],
  ])('sends %s to Check instead of overwriting refreshed credentials', async (_name, incoming) => {
    findUnique.mockResolvedValueOnce(serverRow(storedBefore)).mockResolvedValue(serverRow(storedAfterRefresh));
    const response = await save(incoming);
    expect(response.status).toBe(409);
    expect((await response.json()).check).toBe('/apps/check#botId=bot-1&serverId=server-1');
    expect(update).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });
});

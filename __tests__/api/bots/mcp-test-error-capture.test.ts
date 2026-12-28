import { NextRequest } from 'next/server';
import { POST } from '@/app/api/bots/[id]/mcp-servers/[serverId]/test/route';
import { prisma } from '@/lib/db';
import * as authSession from '@/lib/auth-session';
import * as superAdmin from '@/lib/super-admin';

/**
 * A failing connection test must store the cause, not just the status text (#186).
 *
 * `HTTP 401: Unauthorized` is true and useless. The response body carries the
 * error code (`invalid_token`) and the WWW-Authenticate header points at the
 * resource-metadata document that explains the rejection; both were previously
 * read off the socket and thrown away.
 */

jest.mock('@/lib/db', () => ({
  prisma: {
    botMcpServer: {
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    bot: {
      findUnique: jest.fn(),
    },
    user: {
      findUnique: jest.fn(),
    },
  },
}));

// These tests are about the routes' own work; who may use them is tested in bot-permissions and mcp-servers
jest.mock('@/lib/bot-permissions', () => ({
  canManageBotMcpServers: jest.fn().mockResolvedValue(true),
}));

// The request goes through the pretend fetch (the pinned connection has its own test)
jest.mock('@/lib/mcp/outbound-guard', () => ({
  ...jest.requireActual('@/lib/mcp/outbound-guard'),
  pinnedFetch: jest.fn(async (url: string, init?: RequestInit) => global.fetch(url, init)),
}));

jest.mock('@/lib/auth-session', () => ({
  getSessionUser: jest.fn(),
}));

jest.mock('@/lib/super-admin', () => ({
  isSuperAdmin: jest.fn(() => false),
}));

jest.mock('@/lib/encryption', () => ({
  encryptApiKey: (value: string) => `encrypted:${value}`,
  decryptApiKey: (value: string) => value.replace('encrypted:', ''),
}));

// The request itself goes through the pretend fetch (the pinned connection has its own test); the address check is the allow-list's own
jest.mock('@/lib/mcp/outbound-guard', () => ({
  ...jest.requireActual('@/lib/mcp/outbound-guard'),
  isAllowedServerIp: jest.fn(async () => ({ allowed: true })),
  pinnedFetch: jest.fn(async (url: string, init?: RequestInit) => global.fetch(url, init)),
}));

jest.mock('dns/promises', () => ({
  lookup: jest.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
}));

const BOT_ID = 'bot-123';
const USER_ID = 'user-456';
const SERVER_ID = 'server-789';
const MCP_URL = 'https://mcp.example.com/mcp';

const WWW_AUTHENTICATE =
  'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/api/mcp"';

const originalFetch = global.fetch;

function postTest() {
  return POST(
    new NextRequest(`https://admin.example.com/api/bots/${BOT_ID}/mcp-servers/${SERVER_ID}/test`, {
      method: 'POST',
    }),
    { params: Promise.resolve({ id: BOT_ID, serverId: SERVER_ID }) }
  );
}

function storedResult() {
  return (prisma.botMcpServer.updateMany as jest.Mock).mock.calls[0][0].data.lastTestResult;
}

describe('MCP connection test: failure detail is captured, not discarded', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (authSession.getSessionUser as jest.Mock).mockResolvedValue({
      id: USER_ID,
      uuid: USER_ID,
      email: 'owner@example.com',
      name: 'Owner',
      tags: [],
      isSuperAdmin: false,
    });
    (superAdmin.isSuperAdmin as jest.Mock).mockReturnValue(false);
    (prisma.bot.findUnique as jest.Mock).mockResolvedValue({ id: BOT_ID, createdById: USER_ID });
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({ email: 'owner@example.com' });
    (prisma.botMcpServer.findUnique as jest.Mock).mockResolvedValue({
      id: SERVER_ID,
      botId: BOT_ID,
      name: 'Test MCP',
      serverUrl: MCP_URL,
      authType: 'bearer',
      authConfig: 'encrypted:stored-key',
      headers: null,
      enabled: true,
    });
    (prisma.botMcpServer.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('stores the error code and WWW-Authenticate header from a 401', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'invalid_token' }), {
        status: 401,
        statusText: 'Unauthorized',
        headers: { 'www-authenticate': WWW_AUTHENTICATE },
      })
    ) as unknown as typeof fetch;

    const response = await postTest();
    const body = await response.json();

    expect(body.success).toBe(false);
    expect(body.status).toBe(401);
    expect(body.statusText).toBe('Unauthorized');
    expect(body.errorCode).toBe('invalid_token');
    expect(body.wwwAuthenticate).toBe(WWW_AUTHENTICATE);
    // The message the UI shows now names the cause too.
    expect(body.error).toContain('HTTP 401');
    expect(body.error).toContain('invalid_token');

    const persisted = storedResult();
    expect(persisted.success).toBe(false);
    expect(persisted.status).toBe(401);
    expect(persisted.errorCode).toBe('invalid_token');
    expect(persisted.wwwAuthenticate).toBe(WWW_AUTHENTICATE);
    expect(persisted.errorBody).toContain('invalid_token');
    expect((prisma.botMcpServer.updateMany as jest.Mock).mock.calls[0][0].data.lastTestedAt).toBeInstanceOf(Date);
  });

  it('never stores credential material echoed back by a server', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'bad_request', access_token: 'super-secret-value' }), {
        status: 400,
        statusText: 'Bad Request',
        headers: { 'www-authenticate': 'Bearer error="invalid_request"' },
      })
    ) as unknown as typeof fetch;

    const body = await (await postTest()).json();

    expect(body.errorCode).toBe('bad_request');
    expect(JSON.stringify(body)).not.toContain('super-secret-value');
    // The RFC 6750 challenge stays readable — it is the diagnostic, not a secret.
    expect(body.wwwAuthenticate).toBe('Bearer error="invalid_request"');

    const persisted = JSON.stringify(storedResult());
    expect(persisted).not.toContain('super-secret-value');
    // Nor the bearer key we sent ourselves.
    expect(persisted).not.toContain('stored-key');
  });

  it('redacts and caps the stored WWW-Authenticate value', async () => {
    // The field is documented as redacted, and unlike the body it had no length cap.
    // A future server that echoes credentials in the challenge must not have them
    // stored raw, and a hostile header must not be able to bloat the row.
    const longChallenge =
      `Bearer error="invalid_token", access_token="super-secret-value", ` +
      `resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/${'x'.repeat(400)}"`;

    global.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'invalid_token' }), {
        status: 401,
        statusText: 'Unauthorized',
        headers: { 'www-authenticate': longChallenge },
      })
    ) as unknown as typeof fetch;

    const body = await (await postTest()).json();

    expect(body.wwwAuthenticate).not.toContain('super-secret-value');
    expect(body.wwwAuthenticate).toContain('[redacted]');
    expect(body.wwwAuthenticate.length).toBeLessThanOrEqual(301); // cap + ellipsis
    expect(body.wwwAuthenticate.endsWith('…')).toBe(true);
    // The diagnostic that matters survives: the challenge shape is still readable.
    expect(body.wwwAuthenticate).toContain('resource_metadata');

    expect(storedResult().wwwAuthenticate).not.toContain('super-secret-value');
    expect((storedResult().wwwAuthenticate as string).length).toBeLessThanOrEqual(301);
  });

  it('redacts and caps the stored statusText', async () => {
    // The reason phrase is chosen by the configured endpoint: it can echo credential
    // material there, and it can be unbounded. Every other stored field already goes
    // through redact-then-truncate; this one was copied straight into the stored result
    // and into the error message the panel shows.
    const hostileStatusText = `access_token="super-secret-value" ${'x'.repeat(400)}`;

    global.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'invalid_token' }), {
        status: 401,
        statusText: hostileStatusText,
      })
    ) as unknown as typeof fetch;

    const body = await (await postTest()).json();

    expect(body.statusText).not.toContain('super-secret-value');
    expect(body.statusText).toContain('[redacted]');
    expect((body.statusText as string).length).toBeLessThanOrEqual(301); // cap + ellipsis
    expect(body.statusText.endsWith('…')).toBe(true);
    // The displayed message embeds the sanitised value: it must not leak either.
    expect(body.error).toContain('HTTP 401');
    expect(body.error).not.toContain('super-secret-value');

    const persisted = storedResult();
    expect(persisted.statusText).not.toContain('super-secret-value');
    expect(JSON.stringify(persisted)).not.toContain('super-secret-value');
    expect((persisted.statusText as string).length).toBeLessThanOrEqual(301);
  });

  it('sanitises the statusText stored when a redirect carries no Location header', async () => {
    // Second write site for the same field, and the one that never reaches
    // describeFailure: it has to sanitise its own copy.
    global.fetch = jest.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        statusText: `refresh_token="super-secret-value" ${'y'.repeat(400)}`,
      })
    ) as unknown as typeof fetch;

    const body = await (await postTest()).json();

    expect(body.success).toBe(false);
    expect(body.error).toContain('missing Location header');
    expect(body.statusText).not.toContain('super-secret-value');
    expect((body.statusText as string).length).toBeLessThanOrEqual(301);
    expect(body.statusText.endsWith('…')).toBe(true);

    const persisted = storedResult();
    expect(persisted.statusText).not.toContain('super-secret-value');
    expect(JSON.stringify(persisted)).not.toContain('super-secret-value');
  });

  it('keeps nothing of a Test whose OAuth sign-in was replaced while it ran', async () => {
    const row = { id: SERVER_ID, botId: BOT_ID, name: 'Test MCP', serverUrl: MCP_URL, authType: 'oauth', authConfig: 'encrypted:{"accessToken":"first"}', headers: null, enabled: true };
    (prisma.botMcpServer.findUnique as jest.Mock)
      .mockResolvedValueOnce(row)
      .mockResolvedValue({ ...row, authConfig: 'encrypted:{"accessToken":"second"}' });
    global.fetch = jest.fn().mockImplementation(async () => new Response('{"error":"invalid_token"}', { status: 401 })) as unknown as typeof fetch;

    const body = await (await postTest()).json();

    expect(body.success).toBe(false);
    expect(body.testedAt).toBeUndefined();
    expect(prisma.botMcpServer.updateMany).not.toHaveBeenCalled();
  });

  it('records success without failure detail', async () => {
    const fetchMock = jest.fn(async (_url: string, init: RequestInit) => {
      const payload = JSON.parse(String(init.body)) as { method?: string };
      if (payload.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 'init',
            result: { protocolVersion: '2024-11-05', capabilities: {} },
          }),
          {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json', 'mcp-session-id': 'session-1' },
          }
        );
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: '1',
          result: { tools: [{ name: 'list_meetings' }, { name: 'create_task' }] },
        }),
        { status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' } }
      );
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const body = await (await postTest()).json();

    expect(body.success).toBe(true);
    expect(body.toolCount).toBe(2);
    expect(body.errorCode ?? null).toBeNull();

    const persisted = storedResult();
    expect(persisted.success).toBe(true);
    expect(persisted.toolCount).toBe(2);
    expect(persisted.errorCode).toBeNull();
    expect(persisted.wwwAuthenticate).toBeNull();
  });
});

import { NextRequest } from 'next/server';
import { GET as oauthStart } from '@/app/api/bots/[id]/mcp-servers/[serverId]/oauth/start/route';
import { GET as oauthCallback } from '@/app/api/oauth/mcp-callback/route';
import { markToolReconnected } from '@/lib/tool-signin';
import { prisma } from '@/lib/db';
import * as authSession from '@/lib/auth-session';
import { checkOutboundUrl } from '@/lib/mcp/outbound-guard';

/**
 * RFC 8707 resource indicator (#185).
 *
 * MCP clients MUST send `resource`, addressed to the MCP server's canonical URI,
 * on BOTH the authorization request and the token request — regardless of whether
 * the authorization server supports it. Servers that enforce audience binding
 * reject tokens that are not addressed to them with 401 invalid_token, so a flow
 * that omits it silently produces unusable tokens.
 *
 * These tests pin both requests to the connection's stored serverUrl, used
 * verbatim.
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

jest.mock('@/lib/auth-session', () => ({
  getSessionUser: jest.fn(),
}));

jest.mock('@/lib/super-admin', () => ({
  isSuperAdmin: jest.fn(() => false),
}));

// The real module encrypts with AES-256-GCM; a reversible stub keeps the tests
// about request construction rather than crypto.
jest.mock('@/lib/encryption', () => ({
  encryptApiKey: (value: string) => `enc:${value}`,
  decryptApiKey: (value: string) => value.replace(/^enc:/, ''),
}));

// The destination check resolves DNS; tests decide its verdict instead.
jest.mock('@/lib/tool-signin', () => ({ markToolReconnected: jest.fn() }));
jest.mock('@/lib/mcp/outbound-guard', () => ({
  checkOutboundUrl: jest.fn(),
  pinnedFetch: (url: string) => mockPinned(url),
}));
const mockPinned = jest.fn<Promise<Response>, [string]>();

const ADMIN_BASE = 'https://admin.example.com';
const MCP_SERVER_URL = 'https://mcp.example.com/mcp';
const TOKEN_URL = 'https://auth.example.com/oauth2/token';
const AUTHORIZE_URL = 'https://auth.example.com/oauth2/authorize';
const BOT_ID = 'bot-1';
const SERVER_ID = 'server-1';

const providerConfig = {
  clientId: 'client-abc',
  authorizeUrl: AUTHORIZE_URL,
  tokenUrl: TOKEN_URL,
  scopes: 'openid mcp',
};

const getSessionUser = authSession.getSessionUser as jest.Mock;
const findUnique = prisma.botMcpServer.findUnique as jest.Mock;
// The callback's token write is guarded (`updateMany`); the plain `update` must stay unused,
// or an unguarded write could come back without any test noticing (#198 review).
const update = prisma.botMcpServer.updateMany as jest.Mock;
const plainUpdate = prisma.botMcpServer.update as jest.Mock;
const outboundCheck = checkOutboundUrl as jest.Mock;

const originalEnv = process.env;
const originalFetch = global.fetch;

beforeEach(() => {
  jest.clearAllMocks();
  process.env = {
    ...originalEnv,
    ADMIN_API_URL: ADMIN_BASE,
    CORS_ALLOWED_ORIGINS: ADMIN_BASE,
  };
  getSessionUser.mockResolvedValue({ id: 'user-1' });
  // Starting a sign-in moves the row's generation up; the mocked rows are all at the number the start hands back
  plainUpdate.mockResolvedValue({ signInGeneration: 0 });
  outboundCheck.mockResolvedValue({ allowed: true });
});

afterAll(() => {
  process.env = originalEnv;
  global.fetch = originalFetch;
});

describe('OAuth authorization request carries the RFC 8707 resource indicator', () => {
  it('adds resource=<stored serverUrl> to the authorize URL, verbatim', async () => {
    findUnique.mockResolvedValue({
      id: SERVER_ID,
      botId: BOT_ID,
      authType: 'oauth',
      signInGeneration: 0,
      authConfig: `enc:${JSON.stringify(providerConfig)}`,
      serverUrl: MCP_SERVER_URL,
      bot: { id: BOT_ID, createdById: 'user-1', name: 'Test bot' },
    });

    const request = new NextRequest(
      `${ADMIN_BASE}/api/bots/${BOT_ID}/mcp-servers/${SERVER_ID}/oauth/start`
    );
    const response = await oauthStart(request, {
      params: Promise.resolve({ id: BOT_ID, serverId: SERVER_ID }),
    });

    expect(response.status).toBe(200);
    const { authorizeUrl } = await response.json();
    const url = new URL(authorizeUrl);

    // The value under test: byte-identical to the stored serverUrl, no normalization.
    expect(url.searchParams.get('resource')).toBe(MCP_SERVER_URL);

    // The rest of the request is intact.
    expect(url.origin + url.pathname).toBe(AUTHORIZE_URL);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('client-abc');
    expect(url.searchParams.get('redirect_uri')).toBe(`${ADMIN_BASE}/api/oauth/mcp-callback`);
    expect(url.searchParams.get('scope')).toBe('openid mcp');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBeTruthy();
    expect(url.searchParams.get('state')).toBeTruthy();
  });

  it('emits it once, not duplicated', async () => {
    findUnique.mockResolvedValue({
      id: SERVER_ID,
      botId: BOT_ID,
      authType: 'oauth',
      signInGeneration: 0,
      authConfig: `enc:${JSON.stringify(providerConfig)}`,
      serverUrl: MCP_SERVER_URL,
      bot: { id: BOT_ID, createdById: 'user-1', name: 'Test bot' },
    });

    const request = new NextRequest(
      `${ADMIN_BASE}/api/bots/${BOT_ID}/mcp-servers/${SERVER_ID}/oauth/start`
    );
    const response = await oauthStart(request, {
      params: Promise.resolve({ id: BOT_ID, serverId: SERVER_ID }),
    });
    const { authorizeUrl } = await response.json();

    expect(authorizeUrl.match(/[?&]resource=/g)).toHaveLength(1);
  });

  it('omits the parameter entirely when the row has no server URL', async () => {
    // An empty value would emit `resource=`, which some authorization servers reject
    // as malformed — a worse outcome than omitting it. The token request guards the
    // same way; the two call sites must not differ.
    findUnique.mockResolvedValue({
      id: SERVER_ID,
      botId: BOT_ID,
      authType: 'oauth',
      signInGeneration: 0,
      authConfig: `enc:${JSON.stringify(providerConfig)}`,
      serverUrl: '',
      bot: { id: BOT_ID, createdById: 'user-1', name: 'Test bot' },
    });

    const request = new NextRequest(
      `${ADMIN_BASE}/api/bots/${BOT_ID}/mcp-servers/${SERVER_ID}/oauth/start`
    );
    const response = await oauthStart(request, {
      params: Promise.resolve({ id: BOT_ID, serverId: SERVER_ID }),
    });
    const { authorizeUrl } = await response.json();
    const url = new URL(authorizeUrl);

    expect(url.searchParams.has('resource')).toBe(false);
    expect(authorizeUrl).not.toContain('resource=');
    // The rest of the authorization request is unaffected.
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('state')).toBeTruthy();
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });
});

describe('OAuth token request carries the RFC 8707 resource indicator', () => {
  const stateToken = `enc:${JSON.stringify({
    botId: BOT_ID,
    serverId: SERVER_ID,
    redirectUrl: `${ADMIN_BASE}/admin/bots/${BOT_ID}`,
    codeVerifier: 'test-code-verifier',
    redirectUri: `${ADMIN_BASE}/api/oauth/mcp-callback`,
    exp: Math.floor(Date.now() / 1000) + 600,
  })}`;

  it('includes resource=<stored serverUrl> in the code exchange body', async () => {
    findUnique.mockResolvedValue({
      id: SERVER_ID,
      botId: BOT_ID,
      authType: 'oauth',
      signInGeneration: 0,
      authConfig: `enc:${JSON.stringify(providerConfig)}`,
      serverUrl: MCP_SERVER_URL,
    });
    update.mockResolvedValue({ count: 1 });

    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const request = new NextRequest(
      `${ADMIN_BASE}/api/oauth/mcp-callback?code=auth-code-1&state=${encodeURIComponent(stateToken)}`
    );
    const response = await oauthCallback(request);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe(TOKEN_URL);

    const body = new URLSearchParams(init.body as string);
    expect(body.get('resource')).toBe(MCP_SERVER_URL);
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code')).toBe('auth-code-1');
    expect(body.get('client_id')).toBe('client-abc');
    expect(body.get('code_verifier')).toBe('test-code-verifier');
    expect(body.get('redirect_uri')).toBe(`${ADMIN_BASE}/api/oauth/mcp-callback`);

    // The flow still completes: tokens persisted, endpoints preserved.
    expect(update).toHaveBeenCalledTimes(1);
    expect(plainUpdate).not.toHaveBeenCalled();
    const persisted = JSON.parse(
      (update.mock.calls[0][0].data.authConfig as string).replace(/^enc:/, '')
    );
    expect(persisted.accessToken).toBe('access-1');
    expect(persisted.refreshToken).toBe('refresh-1');
    expect(persisted.tokenUrl).toBe(TOKEN_URL);
    expect(persisted.authorizeUrl).toBe(AUTHORIZE_URL);
    expect(persisted.clientId).toBe('client-abc');

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toContain('oauth=success');
  });

  it('does not send a resource when the row has none (defensive)', async () => {
    findUnique.mockResolvedValue({
      id: SERVER_ID,
      botId: BOT_ID,
      authType: 'oauth',
      signInGeneration: 0,
      authConfig: `enc:${JSON.stringify(providerConfig)}`,
      serverUrl: '',
    });
    update.mockResolvedValue({ count: 1 });

    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'access-1', expires_in: 3600 }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const request = new NextRequest(
      `${ADMIN_BASE}/api/oauth/mcp-callback?code=auth-code-2&state=${encodeURIComponent(stateToken)}`
    );
    await oauthCallback(request);

    const body = new URLSearchParams(fetchMock.mock.calls[0][1].body as string);
    expect(body.get('resource')).toBeNull();
  });
});

describe('the token resource is bound to the authorization, not re-read from the row', () => {
  const stateWithResource = `enc:${JSON.stringify({
    botId: BOT_ID,
    serverId: SERVER_ID,
    redirectUrl: `${ADMIN_BASE}/admin/bots/${BOT_ID}`,
    codeVerifier: 'test-code-verifier',
    redirectUri: `${ADMIN_BASE}/api/oauth/mcp-callback`,
    resource: MCP_SERVER_URL,
    exp: Math.floor(Date.now() / 1000) + 600,
  })}`;

  it('stores the resource in the state token it hands to the provider', async () => {
    findUnique.mockResolvedValue({
      id: SERVER_ID,
      botId: BOT_ID,
      authType: 'oauth',
      signInGeneration: 0,
      authConfig: `enc:${JSON.stringify(providerConfig)}`,
      serverUrl: MCP_SERVER_URL,
      bot: { id: BOT_ID, createdById: 'user-1', name: 'Test bot' },
    });

    const response = await oauthStart(
      new NextRequest(`${ADMIN_BASE}/api/bots/${BOT_ID}/mcp-servers/${SERVER_ID}/oauth/start`),
      { params: Promise.resolve({ id: BOT_ID, serverId: SERVER_ID }) }
    );

    const { authorizeUrl } = await response.json();
    const state = new URL(authorizeUrl).searchParams.get('state') as string;
    const payload = JSON.parse(state.replace(/^enc:/, ''));

    // Without this the token request could only re-read the row, and an edit during the
    // state's ten-minute lifetime would leave the two requests naming different resources.
    expect(payload.resource).toBe(MCP_SERVER_URL);
  });

  it('refuses the exchange when the row was repointed while the authorization was in flight', async () => {
    findUnique.mockResolvedValue({
      id: SERVER_ID,
      botId: BOT_ID,
      authType: 'oauth',
      signInGeneration: 0,
      authConfig: `enc:${JSON.stringify(providerConfig)}`,
      serverUrl: 'https://moved.example.com/mcp',
    });
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    const response = await oauthCallback(
      new NextRequest(
        `${ADMIN_BASE}/api/oauth/mcp-callback?code=auth-code-3&state=${encodeURIComponent(stateWithResource)}`
      )
    );

    // Exchanging it would store a token addressed to the URL the flow was started for
    // against a row that now names a different server: a connection that reports success
    // and then 401s on its next use.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toContain('message=server_url_changed');
  });

  it('exchanges against the state resource when the row still matches', async () => {
    findUnique.mockResolvedValue({
      id: SERVER_ID,
      botId: BOT_ID,
      authType: 'oauth',
      signInGeneration: 0,
      authConfig: `enc:${JSON.stringify(providerConfig)}`,
      serverUrl: MCP_SERVER_URL,
    });
    update.mockResolvedValue({ count: 1 });

    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'access-1', expires_in: 3600 }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const response = await oauthCallback(
      new NextRequest(
        `${ADMIN_BASE}/api/oauth/mcp-callback?code=auth-code-4&state=${encodeURIComponent(stateWithResource)}`
      )
    );

    const body = new URLSearchParams(fetchMock.mock.calls[0][1].body as string);
    expect(body.get('resource')).toBe(MCP_SERVER_URL);
    expect(update).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toContain('oauth=success');
  });
});

describe('the code exchange applies the DNS-aware destination check', () => {
  const stateToken = `enc:${JSON.stringify({
    botId: BOT_ID,
    serverId: SERVER_ID,
    redirectUrl: `${ADMIN_BASE}/admin/bots/${BOT_ID}`,
    codeVerifier: 'test-code-verifier',
    redirectUri: `${ADMIN_BASE}/api/oauth/mcp-callback`,
    resource: MCP_SERVER_URL,
    exp: Math.floor(Date.now() / 1000) + 600,
  })}`;

  beforeEach(() => {
    findUnique.mockResolvedValue({
      id: SERVER_ID,
      botId: BOT_ID,
      authType: 'oauth',
      signInGeneration: 0,
      authConfig: `enc:${JSON.stringify(providerConfig)}`,
      serverUrl: MCP_SERVER_URL,
    });
    update.mockResolvedValue({ count: 1 });
  });

  it('refuses to send the code and client secret to a token endpoint that fails the check', async () => {
    // A public hostname that resolves to a private address passes the hostname-only check
    // this route already had; the DNS step is what catches it (#193 review).
    outboundCheck.mockResolvedValue({ allowed: false, error: 'Server resolves to private IP range (10.x.x.x)' });
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    const response = await oauthCallback(
      new NextRequest(
        `${ADMIN_BASE}/api/oauth/mcp-callback?code=auth-code-5&state=${encodeURIComponent(stateToken)}`
      )
    );

    expect(outboundCheck).toHaveBeenCalledWith(TOKEN_URL);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toContain('message=ssrf_blocked');
  });

  it('checks the token endpoint before exchanging when it passes', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const response = await oauthCallback(
      new NextRequest(
        `${ADMIN_BASE}/api/oauth/mcp-callback?code=auth-code-6&state=${encodeURIComponent(stateToken)}`
      )
    );

    expect(outboundCheck).toHaveBeenCalledWith(TOKEN_URL);
    expect(outboundCheck.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[0]);
    // A redirect would carry the code and client secret past the check (#193 review).
    expect(fetchMock.mock.calls[0][1].redirect).toBe('error');
    expect(response.headers.get('location')).toContain('oauth=success');
  });
});

describe('the login stores its tokens only on the connection it was started for', () => {
  // The code exchange takes seconds; a refresh or a settings save can land meanwhile
  // (#193 review).
  const stateToken = `enc:${JSON.stringify({
    botId: BOT_ID,
    serverId: SERVER_ID,
    redirectUrl: `${ADMIN_BASE}/admin/bots/${BOT_ID}`,
    codeVerifier: 'test-code-verifier',
    redirectUri: `${ADMIN_BASE}/api/oauth/mcp-callback`,
    resource: MCP_SERVER_URL,
    exp: Math.floor(Date.now() / 1000) + 600,
  })}`;
  const startedFrom = `enc:${JSON.stringify(providerConfig)}`;
  const row = (authConfig: string, serverUrl = MCP_SERVER_URL) => ({
    id: SERVER_ID,
    botId: BOT_ID,
    authType: 'oauth',
      signInGeneration: 0,
    authConfig,
    serverUrl,
  });

  function callback() {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'access-new', refresh_token: 'refresh-new', expires_in: 3600 }),
    }) as unknown as typeof fetch;
    return oauthCallback(
      new NextRequest(`${ADMIN_BASE}/api/oauth/mcp-callback?code=auth-code-1&state=${encodeURIComponent(stateToken)}`)
    );
  }

  it('guards the write on the server URL and settings it read', async () => {
    findUnique.mockResolvedValueOnce(row(startedFrom));
    update.mockResolvedValueOnce({ count: 1 });

    const response = await callback();

    expect(update.mock.calls[0][0].where).toEqual({
      id: SERVER_ID,
      serverUrl: MCP_SERVER_URL,
      authConfig: startedFrom,
      signInGeneration: 0,
    });
    expect(plainUpdate).not.toHaveBeenCalled();
    expect(response.headers.get('location')).toContain('oauth=success');
  });

  it('carries the new tokens onto a settings save that landed meanwhile', async () => {
    const saved = `enc:${JSON.stringify({ ...providerConfig, scopes: 'openid mcp mcp:write', accessToken: 'access-old' })}`;
    findUnique.mockResolvedValueOnce(row(startedFrom)).mockResolvedValueOnce(row(saved));
    update.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });

    const response = await callback();

    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[1][0].where).toEqual({ id: SERVER_ID, serverUrl: MCP_SERVER_URL, authConfig: saved, signInGeneration: 0 });
    const written = JSON.parse((update.mock.calls[1][0].data.authConfig as string).replace(/^enc:/, ''));
    expect(written.scopes).toBe('openid mcp mcp:write');
    expect(written.accessToken).toBe('access-new');
    expect(written.refreshToken).toBe('refresh-new');
    expect(plainUpdate).not.toHaveBeenCalled();
    expect(response.headers.get('location')).toContain('oauth=success');
  });

  it('reports the change instead of success when the server URL changed meanwhile', async () => {
    findUnique
      .mockResolvedValueOnce(row(startedFrom))
      .mockResolvedValueOnce(row(startedFrom, 'https://other-mcp.example.com/mcp'));
    update.mockResolvedValueOnce({ count: 0 });

    const response = await callback();

    expect(update).toHaveBeenCalledTimes(1);
    expect(response.headers.get('location')).toContain('message=connection_changed');
    expect(response.headers.get('location')).not.toContain('oauth=success');
  });

  it.each([
    ['https://id.example.com', 'https://new.example.com', false],
    ['https://id.example.com', undefined, false],
    [undefined, 'https://new.example.com', false],
    ['https://id.example.com', 'https://id.example.com', true],
  ] as const)('compares the issuer on a second read (%s to %s)', async (before, after, same) => {
    const config = (issuer?: string) => row(`enc:${JSON.stringify({ ...providerConfig, issuer })}`);
    findUnique.mockResolvedValueOnce(config(before)).mockResolvedValueOnce(config(after));
    update.mockResolvedValueOnce({ count: 0 });
    if (same) update.mockResolvedValueOnce({ count: 1 });
    expect((await callback()).headers.get('location')).toContain(same ? 'oauth=success' : 'message=connection_changed');
    expect(update).toHaveBeenCalledTimes(same ? 2 : 1);
  });

  it('reports the change when the token endpoint or client changed meanwhile', async () => {
    const otherClient = `enc:${JSON.stringify({ ...providerConfig, clientId: 'client-xyz' })}`;
    findUnique.mockResolvedValueOnce(row(startedFrom)).mockResolvedValueOnce(row(otherClient));
    update.mockResolvedValueOnce({ count: 0 });

    const response = await callback();

    expect(update).toHaveBeenCalledTimes(1);
    expect(response.headers.get('location')).toContain('message=connection_changed');
  });
});

describe('a login that keeps losing to concurrent writes', () => {
  const stateToken = `enc:${JSON.stringify({
    botId: BOT_ID,
    serverId: SERVER_ID,
    redirectUrl: `${ADMIN_BASE}/admin/bots/${BOT_ID}`,
    codeVerifier: 'test-code-verifier',
    redirectUri: `${ADMIN_BASE}/api/oauth/mcp-callback`,
    resource: MCP_SERVER_URL,
    exp: Math.floor(Date.now() / 1000) + 600,
  })}`;
  const row = (authConfig: string) => ({
    id: SERVER_ID,
    botId: BOT_ID,
    authType: 'oauth',
      signInGeneration: 0,
    authConfig,
    serverUrl: MCP_SERVER_URL,
  });

  it('asks to connect again instead of reporting that the connection changed', async () => {
    // Same server and issuer every time, only the tokens keep moving (#198 review).
    let n = 0;
    findUnique.mockImplementation(async () =>
      row(`enc:${JSON.stringify({ ...providerConfig, accessToken: `access-${n++}` })}`)
    );
    update.mockResolvedValue({ count: 0 });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'access-new', refresh_token: 'refresh-new', expires_in: 3600 }),
    }) as unknown as typeof fetch;

    const response = await oauthCallback(
      new NextRequest(`${ADMIN_BASE}/api/oauth/mcp-callback?code=auth-code-1&state=${encodeURIComponent(stateToken)}`)
    );

    expect(update).toHaveBeenCalledTimes(3);
    expect(plainUpdate).not.toHaveBeenCalled();
    expect(response.headers.get('location')).toContain('message=connection_busy_try_again');
    expect(response.headers.get('location')).not.toContain('connection_changed');
  });
});

describe('a fresh sign-in remembers who made it and clears a lost one (game #1819)', () => {
  const state = (extra: object) =>
    `enc:${JSON.stringify({
      botId: BOT_ID,
      serverId: SERVER_ID,
      redirectUrl: `${ADMIN_BASE}/admin/bots/${BOT_ID}`,
      codeVerifier: 'test-code-verifier',
      redirectUri: `${ADMIN_BASE}/api/oauth/mcp-callback`,
      exp: Math.floor(Date.now() / 1000) + 600,
      ...extra,
    })}`;

  it('carries the person who started it in the state token', async () => {
    findUnique.mockResolvedValue({
      id: SERVER_ID,
      botId: BOT_ID,
      authType: 'oauth',
      signInGeneration: 0,
      authConfig: `enc:${JSON.stringify(providerConfig)}`,
      serverUrl: MCP_SERVER_URL,
      bot: { id: BOT_ID, createdById: 'user-1', name: 'Test bot' },
    });
    const response = await oauthStart(new NextRequest(`${ADMIN_BASE}/api/bots/${BOT_ID}/mcp-servers/${SERVER_ID}/oauth/start`), {
      params: Promise.resolve({ id: BOT_ID, serverId: SERVER_ID }),
    });
    const { authorizeUrl } = await response.json();
    const payload = JSON.parse((new URL(authorizeUrl).searchParams.get('state') as string).replace(/^enc:/, ''));
    expect(payload.personId).toBe('user-1');
  });

  it.each([
    ['that person', { personId: 'user-7' }, 'user-7'],
    ['no one, when the state names nobody', {}, null],
  ])('tells the connection it was reconnected by %s once the tokens are stored', async (_label, extra, expected) => {
    findUnique.mockResolvedValue({
      id: SERVER_ID,
      botId: BOT_ID,
      authType: 'oauth',
      signInGeneration: 0,
      authConfig: `enc:${JSON.stringify(providerConfig)}`,
      serverUrl: MCP_SERVER_URL,
    });
    update.mockResolvedValue({ count: 1 });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'access-9', refresh_token: 'refresh-9', expires_in: 3600 }),
    }) as unknown as typeof fetch;

    const response = await oauthCallback(new NextRequest(`${ADMIN_BASE}/api/oauth/mcp-callback?code=c&state=${encodeURIComponent(state(extra))}`));
    expect(response.headers.get('location')).toContain('oauth=success');
    expect(markToolReconnected).toHaveBeenCalledWith(SERVER_ID, expected);
  });

  it('does not touch it when the tokens could not be stored', async () => {
    findUnique.mockResolvedValue(null);
    await oauthCallback(new NextRequest(`${ADMIN_BASE}/api/oauth/mcp-callback?code=c&state=${encodeURIComponent(state({ personId: 'user-7' }))}`));
    expect(markToolReconnected).not.toHaveBeenCalled();
  });
});

/** RFC 9207: the issuer named by a return. */
describe('OAuth return names who signed the person in', () => {
  const stateToken = `enc:${JSON.stringify({
    botId: BOT_ID,
    serverId: SERVER_ID,
    redirectUrl: `${ADMIN_BASE}/admin/bots/${BOT_ID}`,
    codeVerifier: 'test-code-verifier',
    redirectUri: `${ADMIN_BASE}/api/oauth/mcp-callback`,
    exp: Math.floor(Date.now() / 1000) + 600,
  })}`;

  const back = async (iss: string | null, config: Record<string, unknown>) => {
    findUnique.mockResolvedValue({ id: SERVER_ID, botId: BOT_ID, authType: 'oauth', signInGeneration: 0, authConfig: `enc:${JSON.stringify(config)}`, serverUrl: MCP_SERVER_URL });
    update.mockResolvedValue({ count: 1 });
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ access_token: 'a', expires_in: 60 }) });
    global.fetch = fetchMock as unknown as typeof fetch;
    const query = `code=c&state=${encodeURIComponent(stateToken)}${iss ? `&iss=${encodeURIComponent(iss)}` : ''}`;
    const response = await oauthCallback(new NextRequest(`${ADMIN_BASE}/api/oauth/mcp-callback?${query}`));
    return { sent: fetchMock.mock.calls.length, to: response.headers.get('location') ?? '' };
  };

  const other = { ...providerConfig, tokenUrl: 'https://codes.other.test/token', issuer: 'https://other.test' };

  it('is not completed when it is neither the issuer set up nor the token address’s site', async () => {
    const result = await back('https://accounts.third.test', other);
    expect(result.sent).toBe(0);
    expect(result.to).toContain('sign_in_mismatch');
  });

  it('is not completed when no issuer was kept and the one named is not of the token address’s site', async () => {
    const result = await back('https://accounts.third.test', providerConfig);
    expect(result.sent).toBe(0);
    expect(result.to).toContain('sign_in_mismatch');
  });

  it('keeps the issuer with the tokens, for the next sign-in', async () => {
    await back('https://other.test', other);
    const written = (update.mock.calls[0][0] as { data: { authConfig: string } }).data.authConfig;
    expect(JSON.parse(written.replace(/^enc:/, ''))).toMatchObject({ issuer: 'https://other.test' });
  });

  it.each([
    ['differs from the one kept by a slash at its end', 'https://other.test/', other],
    ['is only of the site the code is sent to, while another one is kept', 'https://id.example.com', { ...providerConfig, issuer: 'https://somewhere.else.test' }],
  ])('is not completed when the issuer named %s', async (_what, iss, config) => {
    const result = await back(iss, config);
    expect(result.sent).toBe(0);
    expect(result.to).toContain('sign_in_mismatch');
  });

  it.each([
    ['exactly the one set up', 'https://other.test', other],
    ['the site the code is sent to, when none is kept', 'https://id.example.com', providerConfig],
    ['nothing', null, other],
    ['a company’s other domain, when nothing was kept', 'https://accounts.google.com', { ...providerConfig, tokenUrl: 'https://oauth2.googleapis.com/token' }],
  ])('completes a return that names %s', async (_what, iss, config) => {
    expect((await back(iss, config)).sent).toBe(1);
  });
});

describe('the return names who it came from, and the secret is sent the way the App takes it', () => {
  const state = `enc:${JSON.stringify({ botId: BOT_ID, serverId: SERVER_ID, redirectUrl: `${ADMIN_BASE}/admin`, redirectUri: `${ADMIN_BASE}/api/oauth/mcp-callback`, exp: Math.floor(Date.now() / 1000) + 600 })}`;
  const stored = (config: Record<string, unknown>) =>
    findUnique.mockResolvedValue({ id: SERVER_ID, botId: BOT_ID, authType: 'oauth', signInGeneration: 0, authConfig: `enc:${JSON.stringify(config)}`, serverUrl: MCP_SERVER_URL });
  const back = async (iss?: string) => {
    const tokens = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ access_token: 'a' }) });
    global.fetch = tokens as unknown as typeof fetch;
    update.mockResolvedValue({ count: 1 });
    const response = await oauthCallback(new NextRequest(`${ADMIN_BASE}/api/oauth/mcp-callback?code=c&state=${encodeURIComponent(state)}${iss ? `&iss=${encodeURIComponent(iss)}` : ''}`));
    return { response, tokens };
  };
  const issuerNames = (issuer: string, tokenUrl: string) => mockPinned.mockImplementation(async () => new Response(JSON.stringify({ issuer, token_endpoint: tokenUrl }), { status: 200 }));
  const elsewhere = 'https://login.identity-host.test/tenant';

  it('takes an issuer of another site, for a sign-in set up without one, when its own page names the token address', async () => {
    stored(providerConfig);
    issuerNames(elsewhere, TOKEN_URL);
    const { response, tokens } = await back(elsewhere);
    expect(tokens).toHaveBeenCalledTimes(1);
    expect(response.headers.get('location')).toContain('oauth=success');
  });

  // Typed in by hand: the sign-in page and the token address are of different sites, and no issuer was ever written down
  const typed = { ...providerConfig, authorizeUrl: 'https://login.identity-host.test/authorize' };

  it('completes a sign-in typed in by hand whose issuer publishes no page, when it is of the site the person was sent to', async () => {
    stored(typed);
    mockPinned.mockImplementation(async () => new Response('Not found', { status: 404 }));
    const { response, tokens } = await back(elsewhere);
    expect(tokens).toHaveBeenCalledTimes(1);
    expect(response.headers.get('location')).toContain('oauth=success');
  });

  it.each([
    ['its page names another token address', async () => new Response(JSON.stringify({ issuer: 'https://login.identity-host.test/tenant', token_endpoint: 'https://login.identity-host.test/token' }), { status: 200 })],
    ['its page cannot be asked just now', async () => new Response('', { status: 503 })],
  ])('does not complete one when %s', async (_what, page) => {
    stored(typed);
    mockPinned.mockImplementation(page);
    const { response, tokens } = await back(elsewhere);
    expect(tokens).not.toHaveBeenCalled();
    expect(response.headers.get('location')).toContain('sign_in_mismatch');
  });

  it.each([
    ['whose page names another token address', providerConfig],
    ['when another issuer was kept', { ...providerConfig, issuer: 'https://auth.example.com' }],
  ])('refuses an issuer of another site %s', async (_what, config) => {
    stored(config);
    issuerNames(elsewhere, config === providerConfig ? 'https://login.identity-host.test/token' : TOKEN_URL);
    const { response, tokens } = await back(elsewhere);
    expect(tokens).not.toHaveBeenCalled();
    expect(response.headers.get('location')).toContain('sign_in_mismatch');
  });

  it('signs in with the setup that waits, sends its secret as a Basic header alone when the App takes only that, and drops the older client', async () => {
    stored({ ...providerConfig, clientId: 'older', accessToken: 'old-token', next: { ...providerConfig, clientSecret: 's p', tokenAuthMethod: 'client_secret_basic' } });
    const { tokens } = await back();
    const init = tokens.mock.calls[0][1] as { headers: Record<string, string>; body: string };
    expect(init.headers.Authorization).toBe(`Basic ${Buffer.from('client-abc:s%20p').toString('base64')}`);
    expect(new URLSearchParams(init.body).get('client_secret')).toBeNull();
    const kept = JSON.parse((update.mock.calls[0][0].data.authConfig as string).replace(/^enc:/, ''));
    expect(kept.tokenAuthMethod).toBe('client_secret_basic');
    expect(kept.clientId).toBe('client-abc');
    expect(kept.next).toBeUndefined();
  });
});

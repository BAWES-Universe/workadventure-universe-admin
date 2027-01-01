/**
 * PUT /api/bots/:id/mcp-servers/:serverId/sign-in (game #1819): only the bot server may report, the body is checked, and the
 * answer says whether anything changed.
 */
import { NextRequest } from 'next/server';
import { PUT } from '@/app/api/bots/[id]/mcp-servers/[serverId]/sign-in/route';
import * as signIn from '@/lib/tool-signin';
import { prisma } from '@/lib/db';
import { credentialStamp } from '@/lib/mcp/credential-stamp';
import { encryptApiKey } from '@/lib/encryption';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/tool-signin', () => ({ reportToolSignIn: jest.fn(), noteToolWorked: jest.fn() }));
jest.mock('@/lib/db', () => ({ prisma: { botMcpServer: { findFirst: jest.fn() } } }));

const report = signIn.reportToolSignIn as jest.Mock;
const worked = signIn.noteToolWorked as jest.Mock;
const params = { params: Promise.resolve({ id: 'bot-1', serverId: 'srv-1' }) };
const call = (body: unknown, token?: string) =>
  PUT(
    new NextRequest('http://localhost:3333/api/bots/bot-1/mcp-servers/srv-1/sign-in', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    params,
  );

beforeEach(() => {
  jest.resetAllMocks();
  process.env.ADMIN_API_TOKEN = 'bot-server-token';
});

describe('reporting a tool sign-in', () => {
  it('turns away anyone but the bot server', async () => {
    expect((await call({ state: 'expired' })).status).toBe(401);
    expect((await call({ state: 'expired' }, 'wrong')).status).toBe(401);
    expect(report).not.toHaveBeenCalled();
  });

  it('turns everyone away when no token is configured', async () => {
    delete process.env.ADMIN_API_TOKEN;
    expect((await call({ state: 'expired' }, 'undefined')).status).toBe(401);
  });

  it('refuses a bad body', async () => {
    for (const body of [{ state: 'broken' }, {}, { state: 'expired', status: 500 }, { state: 'expired', at: 'yesterday' }, 'not json']) {
      expect((await call(body, 'bot-server-token')).status).toBe(400);
    }
    expect(report).not.toHaveBeenCalled();
  });

  it('passes the report on and answers whether anything changed', async () => {
    report.mockResolvedValue({ changed: true });
    const response = await call({ state: 'expired', at: '2026-11-05T09:54:00.000Z', status: 401 }, 'bot-server-token');
    expect([response.status, await response.json()]).toEqual([200, { changed: true }]);
    expect(report).toHaveBeenCalledWith('bot-1', 'srv-1', { state: 'expired', at: new Date('2026-11-05T09:54:00.000Z'), status: 401 });
  });

  it('takes "no-answer" and "ok" with no time or status', async () => {
    report.mockResolvedValue({ changed: false });
    expect((await call({ state: 'no-answer' }, 'bot-server-token')).status).toBe(200);
    expect((await call({ state: 'ok' }, 'bot-server-token')).status).toBe(200);
    expect(report).toHaveBeenLastCalledWith('bot-1', 'srv-1', { state: 'ok', at: undefined, status: null });
  });

  it('is a 404 when the bot has no such server', async () => {
    report.mockResolvedValue(null);
    expect((await call({ state: 'ok' }, 'bot-server-token')).status).toBe(404);
  });

  it('is a 500 that is reported when saving fails', async () => {
    report.mockRejectedValue(new Error('db down'));
    expect((await call({ state: 'ok' }, 'bot-server-token')).status).toBe(500);
  });
});

describe('a real call', () => {
  it('that was refused is passed on as one', async () => {
    report.mockResolvedValue({ changed: true });
    await call({ state: 'expired', status: 401, onCall: true }, 'bot-server-token');
    expect(report).toHaveBeenCalledWith('bot-1', 'srv-1', expect.objectContaining({ state: 'expired', onCall: true }));
  });

  it('that worked is kept, not reported as a reconnect', async () => {
    worked.mockResolvedValue({ changed: false });
    expect((await call({ state: 'ok', used: true }, 'bot-server-token')).status).toBe(200);
    expect(worked).toHaveBeenCalledWith('bot-1', 'srv-1', undefined, undefined, false, undefined);
    expect(report).not.toHaveBeenCalled();
  });
});

describe('when it was seen', () => {
  it('is worked out on this server’s clock when the bot server says how long ago', async () => {
    worked.mockResolvedValue({ changed: false });
    const before = Date.now();
    expect((await call({ state: 'ok', used: true, at: '2000-01-01T00:00:00Z', ageMs: 5000 }, 'bot-server-token')).status).toBe(200);
    const at = worked.mock.calls[worked.mock.calls.length - 1][2] as Date;
    expect(at.getTime()).toBeGreaterThanOrEqual(before - 5000);
    expect(at.getTime()).toBeLessThanOrEqual(Date.now() - 5000);
  });

  it('dates a failure a moment earlier, for the time the report took to arrive', async () => {
    report.mockResolvedValue({ changed: true });
    const before = Date.now();
    await call({ state: 'expired', ageMs: 0, status: 401 }, 'bot-server-token');
    const sent = report.mock.calls[report.mock.calls.length - 1][2] as { at: Date; keyAt: Date };
    // Only the comparison with a newly saved key is moved; the order of calls is what was seen
    expect(sent.at.getTime()).toBeGreaterThanOrEqual(before);
    expect(sent.keyAt.getTime()).toBe(sent.at.getTime() - 1000);
  });

  it('gives a success the same allowance, so a failure seen just after it still counts', async () => {
    report.mockResolvedValue({ changed: true });
    worked.mockResolvedValue({ changed: true });
    await call({ state: 'ok', ageMs: 0 }, 'bot-server-token');
    const sent = report.mock.calls[report.mock.calls.length - 1][2] as { at: Date; keyAt: Date };
    expect(sent.keyAt.getTime()).toBe(sent.at.getTime() - 1000);
    await call({ state: 'ok', used: true, ageMs: 0 }, 'bot-server-token');
    const [, , at, keyAt] = worked.mock.calls[worked.mock.calls.length - 1] as [string, string, Date, Date];
    expect(keyAt.getTime()).toBe(at.getTime() - 1000);
  });
});


describe('which key it was', () => {
  const row = { id: 'srv-1', botId: 'bot-1', connectionId: null, serverUrl: 'https://app.example.com/mcp', authType: 'api-key', authConfig: 'sealed-new', headers: null, keyHeader: null };
  const find = prisma.botMcpServer.findFirst as jest.Mock;

  it('changes nothing for a report about a key that has been replaced', async () => {
    find.mockResolvedValue(row);
    const earlier = credentialStamp({ ...row, authConfig: 'sealed-old' });
    for (const body of [{ state: 'ok', used: true }, { state: 'expired', status: 401, onCall: true }]) {
      const response = await call({ ...body, credential: earlier }, 'bot-server-token');
      expect([response.status, await response.json()]).toEqual([200, { changed: false }]);
    }
    expect(report).not.toHaveBeenCalled();
    expect(worked).not.toHaveBeenCalled();
  });

  it('takes one about the key saved now, and one that names none', async () => {
    find.mockResolvedValue(row);
    worked.mockResolvedValue({ changed: true });
    await call({ state: 'ok', used: true, credential: credentialStamp(row) }, 'bot-server-token');
    await call({ state: 'ok', used: true }, 'bot-server-token');
    expect(worked).toHaveBeenCalledTimes(2);
  });

  it('carries the checked credential into untimed success and failure writes', async () => {
    find.mockResolvedValue(row);
    report.mockResolvedValue({ changed: false });
    worked.mockResolvedValue({ changed: false });
    const credential = credentialStamp(row);
    await call({ state: 'ok', used: true, credential }, 'bot-server-token');
    await call({ state: 'expired', credential }, 'bot-server-token');
    const match = expect.objectContaining({
      connectionId: null,
      server: expect.objectContaining({ authConfig: row.authConfig, serverUrl: row.serverUrl }),
    });
    expect(worked).toHaveBeenCalledWith('bot-1', 'srv-1', undefined, undefined, false, match);
    expect(report).toHaveBeenCalledWith('bot-1', 'srv-1', expect.objectContaining({ state: 'expired', match }));
  });

  it('names the address too, so what was met at the old one is not taken for the new one', () => {
    const open = { ...row, authType: 'none', authConfig: null };
    expect(credentialStamp(open)).not.toBe(credentialStamp({ ...open, serverUrl: 'https://other.example.com/mcp' }));
    expect(credentialStamp(open)).toBe(credentialStamp({ ...open, serverUrl: 'https://APP.example.com:443/mcp' }));
  });

  it('names a sign-in by when it was made, so a renewed token is the same one', () => {
    process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
    const stamp = (config: object) => credentialStamp({ serverUrl: row.serverUrl, authType: 'oauth', authConfig: encryptApiKey(JSON.stringify(config)) });
    expect(stamp({ accessToken: 'a', signedInAt: 1 })).toBe(stamp({ accessToken: 'b', signedInAt: 1 }));
    expect(stamp({ accessToken: 'a', signedInAt: 1 })).not.toBe(stamp({ accessToken: 'a', signedInAt: 2 }));
    expect(stamp({ accessToken: 'a' })).toBeNull();
  });
});

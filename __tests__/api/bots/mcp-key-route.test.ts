/**
 * POST /api/bots/:id/mcp-servers/:serverId/key: replacing a Brick's own key. Checked first; a refused key leaves the saved one.
 */
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/bots/[id]/mcp-servers/route';
import { getSessionUser } from '@/lib/auth-session';
import { canManageBotMcpServers } from '@/lib/bot-permissions';
import { KEY_SAVE_LIMIT_MS } from '@/lib/mcp/test-result';
import { POST } from '@/app/api/bots/[id]/mcp-servers/[serverId]/key/route';
import { prisma } from '@/lib/db';
import { checkMcpApp } from '@/lib/mcp/check-app';
import { markToolReconnected } from '@/lib/tool-signin';
import { recordCheck } from '@/lib/mcp/record-check';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@/lib/bot-permissions', () => ({ canManageBotMcpServers: jest.fn() }));
jest.mock('@/lib/encryption', () => ({ encryptApiKey: (value: string) => `enc:${value}`, decryptApiKey: (value: string) => value.replace(/^enc:/, '') }));
jest.mock('@/lib/mcp/check-app', () => ({ ...jest.requireActual('@/lib/mcp/check-app'), checkMcpApp: jest.fn() }));
jest.mock('@/lib/mcp/record-check', () => ({ ...jest.requireActual('@/lib/mcp/record-check'), recordCheck: jest.fn() }));
jest.mock('@/lib/tool-signin', () => ({ markToolReconnected: jest.fn() }));
jest.mock('@/lib/db', () => ({
  prisma: {
    botMcpServer: { findUnique: jest.fn(), findMany: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
    bot: { findUnique: jest.fn(async () => ({ id: 'b1' })) },
    user: { findUnique: jest.fn(async () => ({ email: 'owner@example.test' })) },
  },
}));

const db = prisma.botMcpServer as unknown as Record<'findUnique' | 'updateMany' | 'update', jest.Mock>;
const check = checkMcpApp as jest.Mock;
const keySaveId = '5fe22991-af68-4372-a798-010e8e22e3b7';
const ROW = { id: 's1', botId: 'b1', connectionId: null, serverUrl: 'https://stitch.googleapis.com/mcp', authType: 'api-key', authConfig: 'enc:old', headers: null as Record<string, string> | null, keyHeader: 'X-API-Key' as string | null };
const call = async (body: unknown, token = 'token') => {
  const response = await POST(
    new NextRequest('http://localhost/api/bots/b1/mcp-servers/s1/key', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: 'b1', serverId: 's1' }) },
  );
  return { status: response.status, body: await response.json() };
};

beforeEach(() => {
  jest.clearAllMocks();
  process.env.ADMIN_API_TOKEN = 'token';
  db.findUnique.mockResolvedValue(ROW);
  db.updateMany.mockResolvedValue({ count: 1 });
  check.mockResolvedValue({ success: true, check: 'accepted', toolCount: 18, toolNames: [] });
});

it('saves a key the app accepts, under the header chosen, and records it', async () => {
  const { body } = await call({ key: 'new', header: 'X-Goog-Api-Key' });
  expect(body).toMatchObject({ saved: true, check: 'accepted' });
  expect(check).toHaveBeenCalledWith(expect.objectContaining({ authConfig: 'enc:new', keyHeader: null }));
  // Google's own name is not stored: it keeps following the address
  expect(db.updateMany.mock.calls[0][0].data).toEqual({
    authConfig: 'enc:new', keyHeader: null, reconnectedAt: expect.any(Date), lastWorkedAt: null,
    lastTestedAt: expect.any(Date), lastTestResult: expect.objectContaining({ check: 'accepted' }),
  });
  expect(db.updateMany.mock.calls[0][0].data.lastTestResult).not.toHaveProperty('keySaveId');
  expect(db.updateMany.mock.calls[0][0].where).toMatchObject({ authConfig: 'enc:old', keyHeader: 'X-API-Key' });
  const savedAt = db.updateMany.mock.calls[0][0].data.reconnectedAt as Date;
  expect(markToolReconnected).toHaveBeenCalledWith('s1', null, savedAt);
  expect((recordCheck as jest.Mock).mock.calls[0][3].getTime()).toBe(savedAt.getTime() + 1);
  expect(db.updateMany).toHaveBeenCalledTimes(1);
  expect((recordCheck as jest.Mock).mock.calls[0][4].server).toMatchObject({ authConfig: 'enc:new', keyHeader: null, connectionId: null });
});

it('sends no key to an address without https', async () => {
  db.findUnique.mockResolvedValue({ ...ROW, serverUrl: 'http://mcp.example.com/mcp' });
  const { status, body } = await call({ key: 'new' });
  expect(status).toBe(400);
  expect(body).toMatchObject({ code: 'needs-https' });
  expect(check).not.toHaveBeenCalled();
});

it('does not save a key the app refuses: the one in use stays', async () => {
  check.mockResolvedValue({ success: false, check: 'refused', toolCount: 18, toolNames: [], status: 401 });
  const { body } = await call({ key: 'wrong' });
  expect(body).toMatchObject({ saved: false, check: 'refused', status: 401 });
  expect(db.updateMany).not.toHaveBeenCalled();
  expect(markToolReconnected).not.toHaveBeenCalled();
  expect(recordCheck).not.toHaveBeenCalled();
});

it('starts no write when the check outran its limit', async () => {
  let now = 1_000_000;
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
  check.mockImplementation(async () => {
    now += KEY_SAVE_LIMIT_MS;
    return { success: true, check: 'accepted', toolCount: 1, toolNames: [] };
  });
  const { body } = await call({ key: 'new' });
  clock.mockRestore();
  expect(body).toMatchObject({ saved: false, success: false });
  expect(db.updateMany).not.toHaveBeenCalled();
});

it('waits for a pending write across the time limit and reads this save back through the App list', async () => {
  let now = 1_000_000;
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
  let commit!: () => void;
  let started!: () => void;
  const writing = new Promise<void>((resolve) => { started = resolve; });
  db.updateMany.mockImplementationOnce(() => new Promise((resolve) => {
    commit = () => resolve({ count: 1 });
    started();
  }));
  try {
    const done = jest.fn();
    const saving = call({ key: 'new', keySaveId }).then(done);
    await writing;
    now += KEY_SAVE_LIMIT_MS * 2;
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).not.toHaveBeenCalled();
    commit();
    await saving;
    expect(done).toHaveBeenCalledWith({ status: 200, body: expect.objectContaining({ saved: true }) });
  } finally {
    clock.mockRestore();
  }

  expect(db.updateMany).toHaveBeenCalledTimes(1);
  const { data } = db.updateMany.mock.calls[0][0];
  expect(data).toMatchObject({ authConfig: 'enc:new', lastTestedAt: data.reconnectedAt, lastTestResult: { keySaveId, check: 'accepted' } });
  const readApp = async (authConfig: string) => {
    (getSessionUser as jest.Mock).mockResolvedValueOnce({ id: 'owner' });
    (canManageBotMcpServers as jest.Mock).mockResolvedValueOnce(true);
    (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValueOnce([{ ...ROW, ...data, authConfig }]);
    const list = await GET(new NextRequest('http://localhost/api/bots/b1/mcp-servers'), { params: Promise.resolve({ id: 'b1' }) });
    const [app] = await list.json();
    return app;
  };
  const app = await readApp('enc:new');
  expect(app.lastTestResult).toMatchObject({ keySaveId, check: 'accepted', success: true, testRevision: app.testRevision });
  expect(app).not.toHaveProperty('authConfig');
  expect((await readApp('enc:newer')).lastTestResult).toBeNull();
});

it('leaves an uncertain write outcome indeterminate', async () => {
  db.updateMany.mockRejectedValueOnce(new Error('lost database connection'));
  const { body, status } = await call({ key: 'new', keySaveId });
  expect(status).toBe(500);
  expect(body).not.toHaveProperty('saved');
  expect(recordCheck).not.toHaveBeenCalled();
});

it('only accepts an opaque UUID as a save id', async () => {
  expect((await call({ key: 'new', keySaveId: 'bad id' })).status).toBe(400);
  expect(db.updateMany).not.toHaveBeenCalled();
});

it('keeps the saved key when only the header name changes', async () => {
  await call({ header: 'X-Goog-Api-Key', keySaveId });
  expect(db.updateMany.mock.calls[0][0].data).toEqual({
    authConfig: 'enc:old', keyHeader: null, reconnectedAt: expect.any(Date), lastWorkedAt: null,
    lastTestedAt: expect.any(Date), lastTestResult: expect.objectContaining({ keySaveId, check: 'accepted' }),
  });
});

it('saves a key that cannot be checked and says so', async () => {
  check.mockResolvedValue({ success: true, check: 'unchecked', toolCount: 2, toolNames: [] });
  expect((await call({ key: 'new' })).body).toMatchObject({ saved: true, check: 'unchecked' });
  expect(db.updateMany).toHaveBeenCalled();
});

it('takes away an extra header of the same name, which would be sent in the key’s place', async () => {
  db.findUnique.mockResolvedValue({ ...ROW, headers: { 'x-goog-api-key': 'stale', 'X-Tenant': '1' } });
  await call({ key: 'new', header: 'X-Goog-Api-Key' });
  expect(db.updateMany.mock.calls[0][0].data.headers).toEqual({ 'X-Tenant': '1' });
});

it('turns away a header name the request itself uses, and a key that cannot be sent', async () => {
  expect((await call({ key: 'new', header: 'Cookie' })).status).toBe(400);
  expect((await call({ key: 'ne—w' })).status).toBe(400);
  expect(check).not.toHaveBeenCalled();
});

it('is not for an app lent to the Brick, an app with no key, or a stranger', async () => {
  db.findUnique.mockResolvedValue({ ...ROW, connectionId: 'c1' });
  expect((await call({ key: 'new' })).status).toBe(409);
  db.findUnique.mockResolvedValue({ ...ROW, authType: 'oauth' });
  expect((await call({ key: 'new' })).status).toBe(400);
  expect((await call({ key: 'new' }, 'wrong')).status).toBe(401);
});

it('says so when the app was changed while the key was being checked', async () => {
  db.updateMany.mockResolvedValue({ count: 0 });
  expect((await call({ key: 'new' })).status).toBe(409);
  expect(markToolReconnected).not.toHaveBeenCalled();
});

it('leaves the extra headers unwritten when none has the key’s name, and saves only if they did not change meanwhile', async () => {
  db.findUnique.mockResolvedValue({ ...ROW, headers: { 'X-Tenant': '1' } });
  await call({ key: 'new', header: 'X-Goog-Api-Key' });
  expect(db.updateMany.mock.calls[0][0].data).not.toHaveProperty('headers');
  expect(db.updateMany.mock.calls[0][0].where.headers).toEqual({ equals: { 'X-Tenant': '1' } });
});

it('keeps the saved key when the app answers with an error it cannot read', async () => {
  check.mockResolvedValue({ success: false, toolCount: 0, toolNames: [], error: 'Initialize error: something broke', status: null });
  expect((await call({ key: 'new' })).body).toMatchObject({ saved: false });
  expect(db.updateMany).not.toHaveBeenCalled();
});

it.each([
  [{ error: 'Connection timed out after 10 seconds' }],
  [{ error: 'Initialize failed: HTTP 503', status: 503 }],
  [{ error: 'Initialize failed: HTTP 429', status: 429 }],
  [{ error: 'Initialize failed: HTTP 522', status: 522 }],
])('saves a key unchecked when nothing answered', async (failure) => {
  check.mockResolvedValue({ success: false, toolCount: 0, toolNames: [], ...failure });
  expect((await call({ key: 'new' })).body).toMatchObject({ saved: true });
  expect(db.updateMany).toHaveBeenCalled();
});

it.each([502, 503, 504])('keeps the saved key when a %s says the caller was turned away', async (status) => {
  check.mockResolvedValue({ success: false, toolCount: 0, toolNames: [], error: `Initialize failed: HTTP ${status}`, status, errorBody: 'Unauthorized' });
  expect((await call({ key: 'new' })).body).toMatchObject({ saved: false });
  expect(db.updateMany).not.toHaveBeenCalled();
});

it.each(['Forbidden', 'Access denied', 'Token not valid', 'Not authorized'])('keeps the saved key when a busy answer says "%s"', async (words) => {
  check.mockResolvedValue({ success: false, toolCount: 0, toolNames: [], error: 'Initialize failed: HTTP 429', status: 429, errorBody: words });
  expect((await call({ key: 'new' })).body).toMatchObject({ saved: false });
  expect(db.updateMany).not.toHaveBeenCalled();
});

it.each(['Permission denied', 'You do not have access', 'Not allowed', 'Login required', 'Please sign in', 'Unknown token', 'API key inactive', '{"error":"account suspended"}'])(
  'keeps the saved key when a gateway answer says something else than being down: %s',
  async (words) => {
    check.mockResolvedValue({ success: false, toolCount: 0, toolNames: [], error: 'HTTP 503', status: 503, errorBody: words });
    expect((await call({ key: 'new' })).body).toMatchObject({ saved: false });
    expect(db.updateMany).not.toHaveBeenCalled();
  }
);

it.each(['', 'Service Unavailable', '{"error":"rate limit exceeded"}', 'error code: 522', '<!DOCTYPE html><title>502 Bad gateway</title>', 'no healthy upstream'])(
  'saves the new key when the answer is only about being down: %s',
  async (words) => {
    check.mockResolvedValue({ success: false, toolCount: 0, toolNames: [], error: 'HTTP 503', status: 503, errorBody: words });
    expect((await call({ key: 'new' })).body).toMatchObject({ saved: true });
  }
);

it.each([
  ['HTTP 503', 'Your session timed out, please sign in'],
  ['HTTP 503', 'upstream: permission denied'],
  ['HTTP 503', 'Quota exceeded: this key has no access'],
  ['HTTP 503', '<html><body>Login required</body></html>'],
  ['HTTP 503', '<!DOCTYPE html><p>API key inactive</p>'],
  ['HTTP 503: Login required', ''],
  ['HTTP 503', '{"error":"access_denied","message":"Service Unavailable"}'],
])('keeps the saved key when a busy answer also says something about the caller (%s %s)', async (error, errorBody) => {
  check.mockResolvedValue({ success: false, toolCount: 0, toolNames: [], error, status: 503, errorBody });
  expect((await call({ key: 'new' })).body).toMatchObject({ saved: false });
  expect(db.updateMany).not.toHaveBeenCalled();
});

it.each([
  '<html><body>Subscription expired</body></html>',
  '<html><body>Your credentials are wrong</body></html>',
  'upstream: User is blocked',
  '{"error":"invalidToken","message":"Service Unavailable"}',
  '<html><body>Welcome to Acme</body></html>',
])('keeps the saved key when a gateway answer is not plainly an outage: %s', async (errorBody) => {
  check.mockResolvedValue({ success: false, toolCount: 0, toolNames: [], error: 'HTTP 503', status: 503, errorBody });
  expect((await call({ key: 'new' })).body).toMatchObject({ saved: false });
  expect(db.updateMany).not.toHaveBeenCalled();
});

it.each(['APIKeyInvalid', 'Your permissions are missing', 'No valid tokens', 'Unknown user', 'Payment required'])(
  'keeps the saved key when a gateway answer names the caller: %s',
  async (words) => {
    check.mockResolvedValue({ success: false, toolCount: 0, toolNames: [], error: 'HTTP 503', status: 503, errorBody: `Service Unavailable. ${words}` });
    expect((await call({ key: 'new' })).body).toMatchObject({ saved: false });
    expect(db.updateMany).not.toHaveBeenCalled();
  }
);


it('says the key was saved when only recording the check in the sign-in state fails', async () => {
  (recordCheck as jest.Mock).mockRejectedValueOnce(new Error('db down'));
  const { status, body } = await call({ key: 'new' });
  expect(status).toBe(200);
  expect(body).toMatchObject({ saved: true });
});

it('turns away Accept-Encoding, which the request sets itself', async () => {
  expect((await call({ key: 'new', header: 'Accept-Encoding' })).status).toBe(400);
  expect(check).not.toHaveBeenCalled();
});

it('takes away an extra header under the old name when the header changes, which can hold the old key', async () => {
  db.findUnique.mockResolvedValue({ ...ROW, keyHeader: 'X-Custom-Key', headers: { 'x-custom-key': 'old', 'X-Tenant': '1' } });
  await call({ key: 'new', header: 'X-New-Key' });
  expect(check).toHaveBeenCalledWith(expect.objectContaining({ headers: { 'X-Tenant': '1' } }));
  expect(db.updateMany.mock.calls[0][0].data.headers).toEqual({ 'X-Tenant': '1' });
});

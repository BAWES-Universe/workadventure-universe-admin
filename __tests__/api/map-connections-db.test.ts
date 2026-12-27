/** Synthetic rows only, on the same disposable database as app-sharing-db. */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
const mockUser: { current: { id: string } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
jest.mock('@/lib/mcp/outbound-guard', () => ({
  ...jest.requireActual('@/lib/mcp/outbound-guard'),
  checkOutboundUrl: jest.fn(async () => ({ allowed: true })),
}));
import { prisma } from '@/lib/db';
import { checkAppUse, effectiveServer, WITH_CONNECTION } from '@/lib/app-connections';
import { decryptApiKey } from '@/lib/encryption';
import { GET, POST } from '@/app/api/bots/[id]/mcp-servers/route';
import { GET as start } from '@/app/api/bots/[id]/mcp-servers/[serverId]/oauth/start/route';
import { GET as finish } from '@/app/api/oauth/mcp-callback/route';
import { PATCH, DELETE } from '@/app/api/bots/[id]/mcp-servers/[serverId]/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID();
const token = randomUUID();
const before = { base: process.env.ADMIN_API_URL, admin: process.env.ADMIN_API_TOKEN, key: process.env.ENCRYPTION_KEY };
const req = (method: string, body?: object) => new NextRequest('https://fixture.invalid/api', {
  method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
const route = (id: string, serverId: string) => ({ params: Promise.resolve({ id, serverId }) });
const fields = { name: 'Demo', serverUrl: 'https://sample.example.org/app', authType: 'bearer', authConfig: 'synthetic', headers: { 'X-Example': 'value' } };
const create = (id: string, body: object = fields) => POST(req('POST', body), { params: Promise.resolve({ id }) });

run('map App connections', () => {
  let person = '';
  let universe = '';
  let first = '';
  let second = '';
  beforeAll(async () => {
    process.env.ADMIN_API_URL = 'https://orbit.example.test';
    process.env.ADMIN_API_TOKEN = token;
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    person = (await prisma.user.create({ data: { uuid: tag, email: tag + '@example.test', name: 'Test' } })).id;
    universe = (await prisma.universe.create({ data: { ownerId: person, slug: tag, name: 'Demo' } })).id;
    const world = await prisma.world.create({ data: { universeId: universe, name: 'Demo', slug: tag } });
    const room = await prisma.room.create({ data: { worldId: world.id, slug: tag, name: 'Demo' } });
    const bot = (name: string) => prisma.bot.create({ data: { name, roomId: room.id, createdById: person, behaviorConfig: {} } });
    first = (await bot('First')).id;
    second = (await bot('Second')).id;
  });
  afterAll(async () => {
    if (before.base === undefined) delete process.env.ADMIN_API_URL;
    else process.env.ADMIN_API_URL = before.base;
    if (before.admin === undefined) delete process.env.ADMIN_API_TOKEN;
    else process.env.ADMIN_API_TOKEN = before.admin;
    if (before.key === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = before.key;
    await prisma.universe.deleteMany({ where: { id: universe } });
    await prisma.user.deleteMany({ where: { id: person } });
    await prisma.$disconnect();
  });

  it('gives identical links different connections, preserves encrypted access and never lends to another bot', async () => {
    const a = await create(first);
    const b = await create(second);
    expect([a.status, b.status]).toEqual([201, 201]);
    const server = await a.json();
    const row = await prisma.botMcpServer.findUniqueOrThrow({ where: { id: server.id }, include: WITH_CONNECTION });
    expect(row.connectionId).toBeTruthy();
    expect(row).toMatchObject({ serverUrl: '', authConfig: null, headers: null });
    expect(row.connection).toMatchObject({ ownerId: null, universeId: null, mapBotId: first, connectedById: null });
    const other = await prisma.botMcpServer.findUniqueOrThrow({ where: { id: (await b.json()).id } });
    expect(other.connectionId).not.toBe(row.connectionId);
    const effective = effectiveServer(row);
    expect(decryptApiKey(effective.authConfig!)).toBe(fields.authConfig);
    expect(effective).toMatchObject({ headers: fields.headers, serverUrl: fields.serverUrl, authType: fields.authType });
    await expect(prisma.botMcpServer.create({ data: { botId: second, name: 'Copy', serverUrl: '', connectionId: row.connectionId } })).rejects.toThrow();
    const update = await PATCH(req('PATCH', { name: 'Updated', enabled: false }), route(first, server.id));
    expect(update.status).toBe(200);
    expect(await update.json()).toMatchObject({ name: 'Updated', enabled: false });
    expect((await checkAppUse(first, server.id, {}))?.allowed).toBe(false);
    expect((await DELETE(req('DELETE'), route(first, server.id))).status).toBe(204);
    expect(await prisma.appConnection.findUnique({ where: { id: row.connectionId! } })).toBeNull();
  });

  it('retries in the same scope, refuses a different destination and never moves the old credentials', async () => {
    const requestKey = randomUUID();
    const attempts = await Promise.all([create(first, { ...fields, requestKey }), create(first, { ...fields, requestKey })]);
    expect(attempts.map((attempt) => attempt.status).sort()).toEqual([200, 201]);
    const { id } = await attempts[0].json();
    expect((await attempts[1].json()).id).toBe(id);
    expect((await create(first, { ...fields, requestKey, name: 'Another' })).status).toBe(409);
    expect((await PATCH(req('PATCH', { serverUrl: 'https://other.example.test' }), route(first, id))).status).toBe(409);
    expect((await checkAppUse(first, id, {}))?.allowed).toBe(true);
    expect((await DELETE(req('DELETE'), route(second, id))).status).toBe(404);
  });

  it('does not open a signed-in account to a visitor, a look-up or an owner shortcut', async () => {
    const oauth = await create(first, {
      ...fields, authType: 'oauth',
      authConfig: JSON.stringify({ clientId: 'demo', tokenUrl: 'https://demo.example.org/token', authorizeUrl: 'https://demo.example.org/start' }),
    });
    expect(oauth.status).toBe(201);
    const { id, connectionId } = await oauth.json();
    expect((await checkAppUse(first, id, { requesterKey: tag }))?.allowed).toBe(false);
    expect((await start(req('GET'), route(first, id))).status).toBe(403);
    mockUser.current = { id: person };
    const original = global.fetch;
    try {
      const list = await GET(req('GET'), route(first, id));
      const app = (await list.json()).find((item: { id: string }) => item.id === id);
      expect(app).toMatchObject({ mapApp: true, serverUrl: fields.serverUrl });
      expect(app).not.toHaveProperty('authConfig');
      const opened = await start(new NextRequest('http://localhost/start?redirectUrl=http%3A%2F%2Flocalhost%2Fadmin'), route(first, id));
      const answer = await opened.json();
      expect(answer).toMatchObject({ authorizeUrl: expect.any(String) });
      const state = new URL(answer.authorizeUrl).searchParams.get('state')!;
      global.fetch = jest.fn(async () => new Response(JSON.stringify({ access_token: 'signed-in' }), { status: 200 }));
      const callback = () => finish(new NextRequest('http://localhost/api/oauth/mcp-callback?code=fixture&state=' + encodeURIComponent(state)));
      expect((await callback()).headers.get('location')).toContain('oauth=success');
      expect((await callback()).headers.get('location')).toContain('sign_in_expired');
      expect(global.fetch).toHaveBeenCalledTimes(1);
      const saved = await prisma.appConnection.findUniqueOrThrow({ where: { id: connectionId } });
      expect(saved.connectedById).toBe(person);
      expect(JSON.parse(decryptApiKey(saved.authConfig!)).accessToken).toBe('signed-in');
    } finally {
      global.fetch = original;
      mockUser.current = null;
    }
    expect((await checkAppUse(first, id, { heading: 'lookUp', forOwner: true }))?.allowed).toBe(false);
    expect((await checkAppUse(first, id, { requesterKey: 'other' }))?.allowed).toBe(false);
    expect((await checkAppUse(first, id, { requesterKey: tag }))?.allowed).toBe(true);
  });

  it('keeps a moved sign-in App open to visitors, even with nobody on record as the signer', async () => {
    const app = await prisma.appConnection.create({ data: {
      source: 'map', mapBotId: first, name: 'Moved', serverUrl: fields.serverUrl, authType: 'oauth',
      authConfig: null, connectedById: null, openToVisitors: true,
    } });
    const grant = await prisma.botMcpServer.create({ data: { botId: first, connectionId: app.id, name: 'Moved', serverUrl: '', enabled: true } });
    expect((await checkAppUse(first, grant.id, { requesterKey: 'a-visitor' }))?.allowed).toBe(true);
    expect((await checkAppUse(first, grant.id, {}))?.allowed).toBe(true);
    expect((await checkAppUse(first, grant.id, { heading: 'lookUp' }))?.allowed).toBe(true);
    await prisma.botMcpServer.update({ where: { id: grant.id }, data: { enabled: false } });
    expect(await checkAppUse(first, grant.id, { requesterKey: 'a-visitor' })).toMatchObject({ allowed: false, reason: 'off' });
    expect((await checkAppUse(second, grant.id, {}))).toBeNull();
  });
});

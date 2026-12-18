/** Synthetic rows only, on the same disposable database as app-sharing-db. */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
import { prisma } from '@/lib/db';
import { checkAppUse, effectiveServer, WITH_CONNECTION } from '@/lib/app-connections';
import { decryptApiKey } from '@/lib/encryption';
import { POST } from '@/app/api/bots/[id]/mcp-servers/route';
import { PATCH, DELETE } from '@/app/api/bots/[id]/mcp-servers/[serverId]/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID();
const token = randomUUID();
const before = { admin: process.env.ADMIN_API_TOKEN, key: process.env.ENCRYPTION_KEY };
const req = (method: string, body?: object) => new NextRequest('https://fixture.invalid/api', {
  method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
const route = (id: string, serverId: string) => ({ params: Promise.resolve({ id, serverId }) });
const fields = { name: 'Demo', serverUrl: 'https://sample.example.org/app', authType: 'bearer', authConfig: 'synthetic', headers: { 'X-Example': 'value' } };
const create = (id: string, body = fields) => POST(req('POST', body), { params: Promise.resolve({ id }) });

run('map App connections', () => {
  let person = '';
  let universe = '';
  let first = '';
  let second = '';
  beforeAll(async () => {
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
});

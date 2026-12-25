/**
 * Apps a person connects once, and the Bricks that may use them (game #2001), against a real database: what only the database
 * can show. One connection used by two Bricks; an app taken from one Brick in the middle of a chat; one disconnected in the
 * middle of a chat; a person's app never used for anyone else's request; two renewals at once; a stale or replayed return from
 * a sign-in page; and a grant that no code, and no direct write, can hand to a room bot or to someone else's Brick. Runs only
 * with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/app-connections-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const mockUser: { current: { id: string; isGuest?: boolean } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
jest.mock('@/lib/mcp/outbound-guard', () => ({
  ...jest.requireActual('@/lib/mcp/outbound-guard'),
  checkOutboundUrl: jest.fn(async () => ({ allowed: true })),
  // The App publishes no sign-in details (404). A token request is answered by the fetch a test put in place; nothing else leaves the test
  pinnedFetch: jest.fn(async (url: string, options?: RequestInit) =>
    url === 'https://auth.example.com/oauth2/token' && jest.isMockFunction(global.fetch) ? global.fetch(url, options) : new Response(null, { status: 404 })),
}));

import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { encryptApiKey, decryptApiKey } from '@/lib/encryption';
import {
  checkAppUse,
  createConnection,
  disconnect,
  effectiveServer,
  grantToBrick,
  listConnections,
  markConnectionReconnected,
  newSignInNonce,
  readConnection,
  removeGrant,
  takeSignInNonce,
  WITH_CONNECTION,
} from '@/lib/app-connections';
import { ensureFreshOAuthConfig, LEASE_MS } from '@/lib/mcp/oauth-refresh';
import { approveAgain, connectLink, connectedBefore } from '../helpers/address-approval';
import { reportKeyWorked, reportToolSignIn, syncToolSignInNotices } from '@/lib/tool-signin';
import { GET as listApps, POST as addApp } from '@/app/api/me/apps/route';
import { DELETE as disconnectApp } from '@/app/api/me/apps/[connectionId]/route';
import { POST as letUse } from '@/app/api/me/apps/[connectionId]/bricks/route';
import { DELETE as removeApp } from '@/app/api/me/apps/[connectionId]/bricks/[botId]/route';
import { GET as signInStart } from '@/app/api/me/apps/[connectionId]/sign-in/route';
import { GET as listServers } from '@/app/api/bots/[id]/mcp-servers/route';
import { PATCH as patchServer, DELETE as deleteServer } from '@/app/api/bots/[id]/mcp-servers/[serverId]/route';
import { POST as checkUse } from '@/app/api/bots/[id]/mcp-servers/[serverId]/use/route';
import { GET as signInReturn } from '@/app/api/oauth/mcp-callback/route';

/** Where the App sends the person back: the return address this connection was approved with, carried by the sign-in itself. */
const returnPath = (state: string) => new URL(JSON.parse(decryptApiKey(state)).redirectUri as string).pathname;

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const SERVICE_TOKEN = `service-${tag}`;
const ADMIN_TOKEN = `admin-${tag}`;
const LINK = 'https://mcp.example.com/mcp';
const TOKEN_URL = 'https://auth.example.com/oauth2/token';
const nowSeconds = () => Math.floor(Date.now() / 1000);

let sara = '';
let omar = '';
let saraBrick = '';
let saraStudio = '';
let omarBrick = '';
let roomBot = '';
let universeId = '';
const envBefore = { service: process.env.BOT_SERVICE_TOKEN, admin: process.env.ADMIN_API_TOKEN, adminUrl: process.env.ADMIN_API_URL, key: process.env.ENCRYPTION_KEY };
const fetchBefore = global.fetch;

const oauthConfig = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ clientId: 'client-abc', authorizeUrl: 'https://auth.example.com/oauth2/authorize', tokenUrl: TOKEN_URL, ...extra });

const request = (path: string, init: { method?: string; body?: unknown; token?: string } = {}) =>
  new NextRequest(`http://localhost${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });

/** A connection made before addresses were approved: it renews as it did. A test that signs in approves it first (approveAgain). */
const newOAuthApp = async (ownerId: string, config: Record<string, unknown> = {}) => {
  const connection = await createConnection(ownerId, { name: 'Calendar', serverUrl: LINK, authType: 'oauth', authConfig: oauthConfig(config), source: 'link' });
  await connectedBefore(connection.id);
  return connection;
};

/** An approval the person said yes to for an app, and a card for it that still waits, both named by the Brick's row. */
async function approvalsFor(botId: string, serverId: string) {
  const base = { botId, requesterKey: `sara-${tag}`, conversationKey: 'dm', connectionRef: serverId, toolName: 'create_event', heading: 'changesThings', toolFingerprint: 'fp', policyRevision: 1 };
  const grant = await prisma.botActionGrant.create({
    data: { ...base, scope: { fixed: {}, varies: [] }, idleMinutes: 60, idleExpiresAt: new Date(Date.now() + 3_600_000), absoluteExpiresAt: new Date(Date.now() + 8 * 3_600_000) },
  });
  const card = await prisma.botActionRequest.create({
    data: { ...base, proposalKey: `p-${randomUUID()}`, arguments: encryptApiKey('{}'), argumentsDigest: 'd', reviewExpiresAt: new Date(Date.now() + 600_000) },
  });
  return { grantId: grant.id, cardId: card.id };
}

run('apps a person connects once, in a real database', () => {
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = SERVICE_TOKEN;
    process.env.ADMIN_API_TOKEN = ADMIN_TOKEN;
    process.env.ADMIN_API_URL = 'https://orbit.example.com';
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
    const person = (name: string) => prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
    sara = (await person('sara')).id;
    omar = (await person('omar')).id;
    saraBrick = (await createBrick({ ownerId: sara, name: 'Brick' })).id;
    saraStudio = (await createBrick({ ownerId: sara, name: 'Studio Brick' })).id;
    omarBrick = (await createBrick({ ownerId: omar, name: 'Omar Brick' })).id;
    const universe = await prisma.universe.create({ data: { slug: `acme-${tag}`, name: 'Acme', ownerId: omar } });
    universeId = universe.id;
    const world = await prisma.world.create({ data: { universeId, slug: 'hq', name: 'HQ' } });
    const room = await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby' } });
    roomBot = (await prisma.bot.create({ data: { roomId: room.id, name: 'Nora', createdById: sara, aiProviderRef: `key-${tag}`, aiModel: 'm', behaviorConfig: {} } })).id;
  });

  afterEach(async () => {
    global.fetch = fetchBefore;
    mockUser.current = null;
    await prisma.appConnection.deleteMany({ where: { ownerId: { in: [sara, omar] } } });
    await prisma.botMcpServer.deleteMany({ where: { botId: { in: [saraBrick, saraStudio, omarBrick, roomBot] } } });
    await prisma.botActionRequest.deleteMany({ where: { botId: { in: [saraBrick, saraStudio] } } });
    await prisma.botActionGrant.deleteMany({ where: { botId: { in: [saraBrick, saraStudio] } } });
    await prisma.userNotice.deleteMany({ where: { userId: { in: [sara, omar] } } });
  });

  afterAll(async () => {
    await prisma.universe.deleteMany({ where: { id: universeId } });
    await prisma.user.deleteMany({ where: { id: { in: [sara, omar] } } });
    for (const [key, value] of [['BOT_SERVICE_TOKEN', envBefore.service], ['ADMIN_API_TOKEN', envBefore.admin], ['ADMIN_API_URL', envBefore.adminUrl], ['ENCRYPTION_KEY', envBefore.key]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await prisma.$disconnect();
  });

  /* ------------------------------ logos ------------------------------ */

  it('sends each App from the list with its own logo address, and none for one added by its link, even under a listed name', async () => {
    const listed = (key: string, logoUrl: string | null) =>
      prisma.providerApp.create({ data: { key, name: key, nameKey: key, slugKey: key, blurb: '', categories: [], groups: [], connect: 'signIn', authSchemes: [], providerOrder: 0, logoUrl } });
    const added = [] as string[];
    if (!(await prisma.providerApp.findUnique({ where: { key: 'github' } }))) {
      await listed('github', 'https://logos.composio.dev/api/github');
      added.push('github');
    }
    const ready = `logo${tag}`;
    const bare = `bare${tag}`;
    await listed(ready, 'https://logos.composio.dev/api/x');
    await listed(bare, null);
    added.push(ready, bare);
    try {
      const base = { serverUrl: LINK, authType: 'none' as const, authConfig: null };
      await createConnection(sara, { ...base, name: 'Ready', source: 'ready_made', providerToolkit: ready, connectKind: 'none' });
      await createConnection(sara, { ...base, name: 'No picture', source: 'ready_made', providerToolkit: bare, connectKind: 'none' });
      await createConnection(sara, { ...base, name: 'GitHub', source: 'github', catalogKey: '@github' });
      await createConnection(sara, { ...base, name: ready, source: 'link' });
      const views = await listConnections(sara);
      expect(views.map((view) => view.logo)).toEqual([`/api/me/apps/logo/${ready}`, null, '/api/me/apps/logo/github', null]);
      expect((await readConnection(views[0].id, sara))?.logo).toBe(`/api/me/apps/logo/${ready}`);
    } finally {
      await prisma.providerApp.deleteMany({ where: { key: { in: added } } });
    }
  });

  /* ------------------------------ grants ------------------------------ */

  it('gives a new Brick no app: nothing is granted by default', async () => {
    const connection = await newOAuthApp(sara);
    expect(await prisma.botMcpServer.count({ where: { botId: { in: [saraBrick, saraStudio] } } })).toBe(0);
    const [view] = await listConnections(sara);
    expect(view).toMatchObject({ id: connection.id, bricks: [] });
    const fresh = await createBrick({ ownerId: sara, name: 'Another Brick' });
    expect(await prisma.botMcpServer.count({ where: { botId: fresh.id } })).toBe(0);
    await prisma.bot.delete({ where: { id: fresh.id } });
  });

  it('lets one Brick use it with today’s defaults for the four headings, and keeps the link and the way in on the connection only', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'token-1', refreshToken: 'refresh-1', expiresAt: nowSeconds() + 3600 });
    const grant = await grantToBrick(sara, connection.id, saraBrick);
    expect(grant).toMatchObject({ botId: saraBrick, connectionId: connection.id, lookUpSetting: 'rightAway', makeSetting: 'rightAway', changeSetting: 'asksFirst', deleteSendSetting: 'asksFirst' });
    // Nothing was copied: the row holds neither the link nor the sign-in
    const row = await prisma.botMcpServer.findUniqueOrThrow({ where: { id: grant!.id }, include: WITH_CONNECTION });
    expect(row.serverUrl).toBe('');
    expect(row.authConfig).toBeNull();
    // What is used is read from the connection
    const used = effectiveServer(row);
    expect(used).toMatchObject({ serverUrl: LINK, authType: 'oauth', name: 'Calendar' });
    expect(JSON.parse(decryptApiKey(used.authConfig!))).toMatchObject({ accessToken: 'token-1' });
  });

  it('asked twice gives the same grant', async () => {
    const connection = await newOAuthApp(sara);
    const first = await grantToBrick(sara, connection.id, saraBrick);
    const second = await grantToBrick(sara, connection.id, saraBrick);
    expect(second!.id).toBe(first!.id);
    expect(await prisma.botMcpServer.count({ where: { connectionId: connection.id } })).toBe(1);
  });

  it('never grants to a room bot, to someone else’s Brick, or an app that is not theirs', async () => {
    const mine = await newOAuthApp(sara);
    expect(await grantToBrick(sara, mine.id, roomBot)).toBeNull();
    expect(await grantToBrick(sara, mine.id, omarBrick)).toBeNull();
    const theirs = await newOAuthApp(omar);
    expect(await grantToBrick(sara, theirs.id, saraBrick)).toBeNull();
    expect(await prisma.botMcpServer.count({ where: { connectionId: { in: [mine.id, theirs.id] } } })).toBe(0);
  });

  it('refuses the same grants when written directly, so no code can hand a person’s app to a room or to someone else', async () => {
    const connection = await newOAuthApp(sara);
    const row = (botId: string) => prisma.botMcpServer.create({ data: { botId, connectionId: connection.id, name: 'x', serverUrl: '' } });
    await expect(row(roomBot)).rejects.toThrow(/own Bricks/);
    await expect(row(omarBrick)).rejects.toThrow(/own Bricks/);
    await expect(row(saraBrick)).resolves.toMatchObject({ botId: saraBrick });
    // and a row cannot be moved to another bot afterwards either
    const moved = await prisma.botMcpServer.findFirstOrThrow({ where: { connectionId: connection.id } });
    await expect(prisma.botMcpServer.update({ where: { id: moved.id }, data: { botId: omarBrick } })).rejects.toThrow(/own Bricks/);
  });

  it('leaves every app set up on a bot as before: no connection, and it is read as it is', async () => {
    const own = await prisma.botMcpServer.create({ data: { botId: saraBrick, name: 'Tavily', serverUrl: 'https://tavily.example.com/mcp', authType: 'bearer', authConfig: encryptApiKey('key') } });
    const read = effectiveServer(await prisma.botMcpServer.findUniqueOrThrow({ where: { id: own.id }, include: WITH_CONNECTION }));
    expect(read).toMatchObject({ name: 'Tavily', serverUrl: 'https://tavily.example.com/mcp', authType: 'bearer', connectionId: null });
    expect(await checkAppUse(saraBrick, own.id, {})).toEqual({ allowed: true, viaConnection: false });
  });

  /* --------------------- one connection, two Bricks --------------------- */

  it('serves one connection to two Bricks from the same sign-in, and refreshes it once for both', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'old', refreshToken: 'refresh-1', expiresAt: nowSeconds() - 60 });
    const a = await grantToBrick(sara, connection.id, saraBrick);
    const b = await grantToBrick(sara, connection.id, saraStudio);
    const fetchMock = jest.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return new Response(JSON.stringify({ access_token: 'new', refresh_token: 'refresh-2', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    mockUser.current = null;
    // Orbit holds the sign-in: each Brick's call renews it through Orbit, as POST .../link does
    const renew = async (serverId: string) => {
      const stored = (await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).authConfig!;
      return ensureFreshOAuthConfig({ serverId, connectionId: connection.id, authConfig: stored, serverUrl: LINK });
    };
    const [fromA, fromB] = await Promise.all([renew(a!.id), renew(b!.id)]);
    // The token endpoint was asked ONCE for the two Bricks (a rotating refresh token is spent by the first use)
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fromA.config).toMatchObject({ accessToken: 'new', refreshToken: 'refresh-2' });
    expect(fromB.config).toMatchObject({ accessToken: 'new', refreshToken: 'refresh-2' });
    // and the bot server is told where to send each call, never handed the token or the App's address
    const read = async (botId: string) =>
      (await listServers(request(`/api/bots/${botId}/mcp-servers`, { token: ADMIN_TOKEN }), params({ id: botId }))).json();
    for (const [botId, grant] of [[saraBrick, a!.id], [saraStudio, b!.id]] as const) {
      const rows = await read(botId);
      expect(rows[0]).toMatchObject({ id: grant, connectionId: connection.id, serverUrl: 'urn:orbit:app:' + grant, orbitLink: true, name: 'Calendar' });
      expect(JSON.stringify(rows)).not.toMatch(/refresh-2|client-abc|mcp\.example\.com/);
    }
    // the stored config is the connection's: one row changed, and no grant row holds a token
    expect(JSON.parse(decryptApiKey((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).authConfig!))).toMatchObject({ accessToken: 'new' });
    expect(await prisma.botMcpServer.count({ where: { connectionId: connection.id, authConfig: { not: null } } })).toBe(0);
  });

  it('does not renew a second time when another request holds the renewal: it waits and uses what that one stored', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'old', refreshToken: 'refresh-1', expiresAt: nowSeconds() - 60 });
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    // Another server holds the lease and stores a fresh token a moment later
    await prisma.appConnection.update({ where: { id: connection.id }, data: { refreshLeaseUntil: new Date(Date.now() + LEASE_MS) } });
    const before = (await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).authConfig!;
    const waiting = ensureFreshOAuthConfig({ serverId: 'unused', connectionId: connection.id, authConfig: before, serverUrl: LINK });
    setTimeout(async () => {
      await prisma.appConnection.update({
        where: { id: connection.id },
        data: { authConfig: encryptApiKey(oauthConfig({ accessToken: 'theirs', refreshToken: 'refresh-2', expiresAt: nowSeconds() + 3600 })), refreshLeaseUntil: null },
      });
    }, 400);
    const outcome = await waiting;
    expect(fetchMock).not.toHaveBeenCalled();
    expect(outcome.status).toBe('fresh');
    expect(outcome.config).toMatchObject({ accessToken: 'theirs' });
  });

  it('does not call a stored token that is out of date and cannot be renewed fresh', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'old', refreshToken: 'refresh-1', expiresAt: nowSeconds() - 60 });
    global.fetch = jest.fn() as unknown as typeof fetch;
    await prisma.appConnection.update({ where: { id: connection.id }, data: { refreshLeaseUntil: new Date(Date.now() + LEASE_MS) } });
    const before = (await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).authConfig!;
    const waiting = ensureFreshOAuthConfig({ serverId: 'unused', connectionId: connection.id, authConfig: before, serverUrl: LINK });
    // The one that held the lease stored a token that is already out of date, with nothing to renew it with
    setTimeout(async () => {
      await prisma.appConnection.update({ where: { id: connection.id }, data: { authConfig: encryptApiKey(oauthConfig({ accessToken: 'stale', expiresAt: nowSeconds() - 600 })), refreshLeaseUntil: null } });
    }, 400);
    expect((await waiting).status).toBe('reconnect_required');
  });

  it('holds the lease until a renewal that took over from another request is over, and presents no token it could not read the latest of', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'old', refreshToken: 'refresh-1', expiresAt: nowSeconds() - 60 });
    let leaseDuringRenewal: Date | null | undefined;
    global.fetch = jest.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      leaseDuringRenewal = (await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).refreshLeaseUntil;
      return new Response(JSON.stringify({ access_token: 'new', expires_in: 3600, refresh_token: 'r3' }), { status: 200 });
    }) as unknown as typeof fetch;
    await prisma.appConnection.update({ where: { id: connection.id }, data: { refreshLeaseUntil: new Date(Date.now() + LEASE_MS) } });
    const before = (await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).authConfig!;
    const waiting = ensureFreshOAuthConfig({ serverId: 'unused', connectionId: connection.id, authConfig: before, serverUrl: LINK });
    // The other request stored a token that already needs renewing again, and let go of the lease
    setTimeout(async () => {
      await prisma.appConnection.update({ where: { id: connection.id }, data: { authConfig: encryptApiKey(oauthConfig({ accessToken: 'b', refreshToken: 'refresh-2', expiresAt: nowSeconds() - 60 })), refreshLeaseUntil: null } });
    }, 400);
    expect((await waiting).status).toBe('refreshed');
    expect(leaseDuringRenewal).not.toBeNull();
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).refreshLeaseUntil).toBeNull();
  });

  it('never sends a token to the provider when the connection cannot be read under the lease', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'old', refreshToken: 'refresh-1', expiresAt: nowSeconds() - 60 });
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    const stored = (await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).authConfig!;
    const real = prisma.appConnection.findUnique.bind(prisma.appConnection);
    let calls = 0;
    const spy = jest.spyOn(prisma.appConnection, 'findUnique').mockImplementation(((args: never) => {
      calls += 1;
      // The read after the lease is taken fails
      return (calls >= 1 ? Promise.reject(new Error('db blip')) : real(args)) as never;
    }) as never);
    const outcome = await ensureFreshOAuthConfig({ serverId: 'unused', connectionId: connection.id, authConfig: stored, serverUrl: LINK });
    spy.mockRestore();
    expect(outcome.status).toBe('unavailable');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('takes the renewal over when the one that held it never finished (the lease ends by itself)', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'old', refreshToken: 'refresh-1', expiresAt: nowSeconds() - 60 });
    await prisma.appConnection.update({ where: { id: connection.id }, data: { refreshLeaseUntil: new Date(Date.now() - 1000) } });
    global.fetch = jest.fn(async () => new Response(JSON.stringify({ access_token: 'new', expires_in: 3600, refresh_token: 'r2' }), { status: 200 })) as unknown as typeof fetch;
    const stored = (await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).authConfig!;
    const outcome = await ensureFreshOAuthConfig({ serverId: 'unused', connectionId: connection.id, authConfig: stored, serverUrl: LINK });
    expect(outcome.status).toBe('refreshed');
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).refreshLeaseUntil).toBeNull();
  });

  it('letting go of the renewal lease clears only the lease that request took, never one another request took after it ended', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'old', refreshToken: 'refresh-1', expiresAt: nowSeconds() - 60 });
    const other = new Date(Date.now() + 3 * LEASE_MS);
    // A slow renewal: while it runs, its lease has ended and another request has taken one
    global.fetch = jest.fn(async () => {
      await prisma.appConnection.update({ where: { id: connection.id }, data: { refreshLeaseUntil: other } });
      return new Response(JSON.stringify({ access_token: 'new', expires_in: 3600, refresh_token: 'r2' }), { status: 200 });
    }) as unknown as typeof fetch;
    const stored = (await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).authConfig!;
    const outcome = await ensureFreshOAuthConfig({ serverId: 'unused', connectionId: connection.id, authConfig: stored, serverUrl: LINK });
    expect(outcome.status).toBe('refreshed');
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).refreshLeaseUntil?.getTime()).toBe(other.getTime());
  });

  /* ---------------- taking it away, in the middle of a chat ---------------- */

  it('stops one Brick at once when the app is taken from it, and leaves the other Brick using it', async () => {
    const connection = await newOAuthApp(sara);
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    const b = (await grantToBrick(sara, connection.id, saraStudio))!;
    const asSara = { requesterKey: `sara-${tag}` };
    expect(await checkAppUse(saraBrick, a.id, asSara)).toMatchObject({ allowed: true });
    const { grantId, cardId } = await approvalsFor(saraBrick, a.id);
    const { grantId: otherGrant, cardId: otherCard } = await approvalsFor(saraStudio, b.id);

    // the chat is open; the person taps Remove
    mockUser.current = { id: sara };
    const res = await removeApp(request(`/api/me/apps/${connection.id}/bricks/${saraBrick}`, { method: 'DELETE' }), params({ connectionId: connection.id, botId: saraBrick }));
    expect(res.status).toBe(204);

    // the very next use finds nothing
    expect(await checkAppUse(saraBrick, a.id, asSara)).toBeNull();
    const answer = await (await checkUse(request(`/api/bots/${saraBrick}/mcp-servers/${a.id}/use`, { method: 'POST', token: SERVICE_TOKEN, body: asSara }), params({ id: saraBrick, serverId: a.id }))).json();
    expect(answer).toMatchObject({ allowed: false, reason: 'gone' });
    // every approval for it ended and its waiting card is closed ...
    expect((await prisma.botActionGrant.findUniqueOrThrow({ where: { id: grantId } })).revokedAt).not.toBeNull();
    expect(await prisma.botActionRequest.findUniqueOrThrow({ where: { id: cardId } })).toMatchObject({ status: 'closed', closedReason: 'revoked' });
    // ... and the other Brick is untouched
    expect(await checkAppUse(saraStudio, b.id, asSara)).toMatchObject({ allowed: true });
    expect((await prisma.botActionGrant.findUniqueOrThrow({ where: { id: otherGrant } })).revokedAt).toBeNull();
    expect((await prisma.botActionRequest.findUniqueOrThrow({ where: { id: otherCard } })).status).toBe('waiting');
    expect(await prisma.appConnection.count({ where: { id: connection.id } })).toBe(1);
  });

  it('stops every Brick at once when the app is disconnected, and ends every approval for it', async () => {
    const connection = await newOAuthApp(sara);
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    const b = (await grantToBrick(sara, connection.id, saraStudio))!;
    const first = await approvalsFor(saraBrick, a.id);
    const second = await approvalsFor(saraStudio, b.id);

    mockUser.current = { id: sara };
    const res = await disconnectApp(request(`/api/me/apps/${connection.id}`, { method: 'DELETE' }), params({ connectionId: connection.id }));
    expect(res.status).toBe(204);

    expect(await checkAppUse(saraBrick, a.id, { requesterKey: `sara-${tag}` })).toBeNull();
    expect(await checkAppUse(saraStudio, b.id, { forOwner: true })).toBeNull();
    expect(await prisma.botMcpServer.count({ where: { connectionId: connection.id } })).toBe(0);
    expect(await prisma.appConnection.count({ where: { id: connection.id } })).toBe(0);
    for (const { grantId, cardId } of [first, second]) {
      expect((await prisma.botActionGrant.findUniqueOrThrow({ where: { id: grantId } })).revokedAt).not.toBeNull();
      expect((await prisma.botActionRequest.findUniqueOrThrow({ where: { id: cardId } })).status).toBe('closed');
    }
  });

  it('does not let a card that was open for a removed app be approved afterwards', async () => {
    const connection = await newOAuthApp(sara);
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    const { cardId } = await approvalsFor(saraBrick, a.id);
    expect(await removeGrant(sara, connection.id, saraBrick)).toBe(true);
    const card = await prisma.botActionRequest.findUniqueOrThrow({ where: { id: cardId } });
    expect(card.status).toBe('closed');
    // a second Remove for the same Brick is the same answer as for one that never was
    expect(await removeGrant(sara, connection.id, saraBrick)).toBe(false);
  });

  it('removes a grant through the Brick’s own app route too, ending its approvals, and refuses to change its link there', async () => {
    const connection = await newOAuthApp(sara);
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    const { grantId } = await approvalsFor(saraBrick, a.id);
    mockUser.current = { id: sara };
    const url = `/api/bots/${saraBrick}/mcp-servers/${a.id}`;
    // its switch is its own
    const off = await patchServer(request(url, { method: 'PATCH', body: { enabled: false } }), params({ id: saraBrick, serverId: a.id }));
    expect(off.status).toBe(200);
    expect(await checkAppUse(saraBrick, a.id, { requesterKey: `sara-${tag}` })).toMatchObject({ allowed: false, reason: 'off' });
    // its link, its way in and its name are the app's
    for (const body of [{ serverUrl: 'https://other.example.com/mcp' }, { authType: 'none' }, { authConfig: 'x' }, { name: 'Other' }, { headers: { a: 'b' } }]) {
      const refused = await patchServer(request(url, { method: 'PATCH', body }), params({ id: saraBrick, serverId: a.id }));
      expect(refused.status).toBe(409);
    }
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).serverUrl).toBe(LINK);
    const gone = await deleteServer(request(url, { method: 'DELETE' }), params({ id: saraBrick, serverId: a.id }));
    expect(gone.status).toBe(204);
    expect((await prisma.botActionGrant.findUniqueOrThrow({ where: { id: grantId } })).revokedAt).not.toBeNull();
    expect(await prisma.appConnection.count({ where: { id: connection.id } })).toBe(1);
  });

  /* ----------------------- only for its owner ----------------------- */

  it('is used only for the person who owns it: a second account in the same chat gets nothing', async () => {
    const connection = await newOAuthApp(sara);
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    // the owner, named by uuid or by email
    expect(await checkAppUse(saraBrick, a.id, { requesterKey: `sara-${tag}` })).toEqual({ allowed: true, viaConnection: true });
    expect(await checkAppUse(saraBrick, a.id, { requesterKey: `sara-${tag}@example.test` })).toMatchObject({ allowed: true });
    // the Brick working for its owner on its own (a goal they set)
    expect(await checkAppUse(saraBrick, a.id, { forOwner: true })).toMatchObject({ allowed: true });
    // a second account, by uuid or email; a guest; nobody named; a stranger's key
    const refused = [{ requesterKey: `omar-${tag}` }, { requesterKey: `omar-${tag}@example.test` }, { requesterKey: 'a-guest-session' }, {}];
    for (const input of refused) expect(await checkAppUse(saraBrick, a.id, input)).toEqual({ allowed: false, reason: 'not_owner', viaConnection: true });
    // and the answer over the wire says nothing about the app
    const wire = await (await checkUse(request(`/api/bots/${saraBrick}/mcp-servers/${a.id}/use`, { method: 'POST', token: SERVICE_TOKEN, body: { requesterKey: `omar-${tag}` } }), params({ id: saraBrick, serverId: a.id }))).json();
    expect(wire).toEqual({ allowed: false, reason: 'not_owner', viaConnection: true });
    expect(JSON.stringify(wire)).not.toMatch(/Calendar|mcp\.example|sara/);
  });

  it('refuses a person who is a guest, even when named as the owner', async () => {
    const connection = await newOAuthApp(sara);
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    await prisma.user.update({ where: { id: sara }, data: { isGuest: true } });
    try {
      expect(await checkAppUse(saraBrick, a.id, { requesterKey: `sara-${tag}` })).toMatchObject({ allowed: false, reason: 'not_owner' });
    } finally {
      await prisma.user.update({ where: { id: sara }, data: { isGuest: false } });
    }
  });

  it('asks the bot server’s check only with the service token', async () => {
    const connection = await newOAuthApp(sara);
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    const asked = (token?: string) => checkUse(request(`/api/bots/${saraBrick}/mcp-servers/${a.id}/use`, { method: 'POST', token, body: { forOwner: true } }), params({ id: saraBrick, serverId: a.id }));
    expect((await asked()).status).toBe(401);
    expect((await asked('wrong')).status).toBe(401);
    expect((await asked(ADMIN_TOKEN)).status).toBe(401);
    expect((await asked(SERVICE_TOKEN)).status).toBe(200);
  });

  /* ------------------ a person's own pages are only theirs ------------------ */

  it('lists only the caller’s own apps, and answers someone else’s like one that does not exist', async () => {
    const mine = await newOAuthApp(sara);
    const theirs = await newOAuthApp(omar);
    await grantToBrick(sara, mine.id, saraBrick);
    mockUser.current = { id: sara };
    const listed = await (await listApps(request('/api/me/apps'))).json();
    expect(listed.apps.map((app: { id: string }) => app.id)).toEqual([mine.id]);
    expect(listed.apps[0].bricks).toEqual([expect.objectContaining({ botId: saraBrick, botName: 'Brick', headings: { lookUp: 'rightAway', make: 'rightAway', change: 'asksFirst', deleteSend: 'asksFirst' } })]);
    expect(JSON.stringify(listed)).not.toMatch(/authConfig|accessToken|clientSecret/);
    expect(listed.bricks.map((brick: { id: string }) => brick.id).sort()).toEqual([saraBrick, saraStudio].sort());
    const missing = await disconnectApp(request(`/api/me/apps/${theirs.id}`, { method: 'DELETE' }), params({ connectionId: theirs.id }));
    const nothing = await disconnectApp(request('/api/me/apps/nope', { method: 'DELETE' }), params({ connectionId: 'nope' }));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual(await nothing.json());
    expect(await prisma.appConnection.count({ where: { id: theirs.id } })).toBe(1);
    const letOther = await letUse(request(`/api/me/apps/${theirs.id}/bricks`, { method: 'POST', body: { botId: saraBrick } }), params({ connectionId: theirs.id }));
    expect(letOther.status).toBe(404);
  });

  it('needs a signed-in person who is not a guest', async () => {
    expect((await listApps(request('/api/me/apps'))).status).toBe(401);
    // A guest is read from the account itself
    mockUser.current = { id: sara };
    await prisma.user.update({ where: { id: sara }, data: { isGuest: true } });
    try {
      expect((await listApps(request('/api/me/apps'))).status).toBe(403);
    } finally {
      await prisma.user.update({ where: { id: sara }, data: { isGuest: false } });
    }
  });

  it('adds an app by its link with the same checks a bot’s own takes, and no Brick uses it yet', async () => {
    mockUser.current = { id: sara };
    const bad = await addApp(request('/api/me/apps', { method: 'POST', body: { name: 'x', serverUrl: 'http://127.0.0.1/mcp' } }));
    expect(bad.status).toBe(400);
    const none = await addApp(request('/api/me/apps', { method: 'POST', body: { name: 'Tavily', serverUrl: 'https://tavily.example.com/mcp', authType: 'bearer', authConfig: 'tvly-key' } }));
    // adding one goes to the check screen first, and saves nothing until the person approves it there
    expect(none.status).toBe(409);
    expect(await none.json()).toMatchObject({ check: '/apps/check' });
    expect(await listConnections(sara)).toEqual([]);
    await connectLink(sara, 'Tavily', 'https://tavily.example.com/mcp', 'tvly-key');
    const [view] = await listConnections(sara);
    expect(view).toMatchObject({ name: 'Tavily', source: 'link', connected: true, bricks: [] });
    expect(await prisma.botMcpServer.count({ where: { botId: { in: [saraBrick, saraStudio] } } })).toBe(0);
  });

  /* ------------------------- signing in, and back ------------------------- */

  it('keeps a connection made before this release renewing, and asks for the check only when the person signs in again', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'old', refreshToken: 'refresh-1', expiresAt: nowSeconds() - 60 });
    global.fetch = jest.fn(async () => new Response(JSON.stringify({ access_token: 'new', expires_in: 3600 }), { status: 200 })) as unknown as typeof fetch;
    const stored = (await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).authConfig!;
    expect((await ensureFreshOAuthConfig({ serverId: 'unused', connectionId: connection.id, authConfig: stored, serverUrl: LINK })).status).toBe('refreshed');
    mockUser.current = { id: sara };
    const refused = await signInStart(request(`/api/me/apps/${connection.id}/sign-in?redirectUrl=${encodeURIComponent('http://localhost/admin')}`), params({ connectionId: connection.id }));
    expect(refused.status).toBe(409);
    expect((await refused.json()).check).toBe('/apps/check#connectionId=' + encodeURIComponent(connection.id));
    // Another address is a new App: the old approval does not carry over, and no token is sent anywhere
    await prisma.appConnection.update({ where: { id: connection.id }, data: { serverUrl: 'https://elsewhere.example.com/mcp', authConfig: encryptApiKey(oauthConfig({ accessToken: 'new', refreshToken: 'refresh-1', expiresAt: nowSeconds() - 60 })) } });
    const moved = (await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).authConfig!;
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    expect((await ensureFreshOAuthConfig({ serverId: 'unused', connectionId: connection.id, authConfig: moved, serverUrl: 'https://elsewhere.example.com/mcp' })).status).toBe('unavailable');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('takes the sign-in ticket exactly once, and refuses a return from a sign-in a newer one replaced', async () => {
    const connection = await newOAuthApp(sara);
    const first = await newSignInNonce(connection.id);
    const second = await newSignInNonce(connection.id);
    expect(await takeSignInNonce(connection.id, first)).toBe(false);
    expect(await takeSignInNonce(connection.id, second)).toBe(true);
    expect(await takeSignInNonce(connection.id, second)).toBe(false);
    expect(await takeSignInNonce(connection.id, undefined)).toBe(false);
  });

  it('signs in through the app’s own page once for every Brick, and refuses a replayed or stale return', async () => {
    const connection = await newOAuthApp(sara);
    await approveAgain(sara, connection.id);
    await grantToBrick(sara, connection.id, saraBrick);
    await grantToBrick(sara, connection.id, saraStudio);
    mockUser.current = { id: sara };
    const started = await (await signInStart(request(`/api/me/apps/${connection.id}/sign-in?redirectUrl=${encodeURIComponent('http://localhost/admin')}`), params({ connectionId: connection.id }))).json();
    const address = new URL(started.authorizeUrl);
    expect(address.origin + address.pathname).toBe('https://auth.example.com/oauth2/authorize');
    expect(address.searchParams.get('resource')).toBe(LINK);
    const state = address.searchParams.get('state')!;
    global.fetch = jest.fn(async () => new Response(JSON.stringify({ access_token: 'signed-in', refresh_token: 'r', expires_in: 3600 }), { status: 200 })) as unknown as typeof fetch;

    const back = (s: string) => signInReturn(request(`${returnPath(s)}?code=abc&state=${encodeURIComponent(s)}`));
    const ok = await back(state);
    expect(ok.headers.get('location')).toContain('oauth=success');
    expect(JSON.parse(decryptApiKey((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).authConfig!))).toMatchObject({ accessToken: 'signed-in' });

    // the same return again (a replay, or a reload of the popup)
    const replay = await back(state);
    expect(replay.headers.get('location')).toContain('message=sign_in_expired');
    expect(global.fetch).toHaveBeenCalledTimes(1);

    // an older sign-in whose popup was left open, returning after a newer one started
    const older = new URL((await (await signInStart(request(`/api/me/apps/${connection.id}/sign-in?redirectUrl=${encodeURIComponent('http://localhost/admin')}`), params({ connectionId: connection.id }))).json()).authorizeUrl).searchParams.get('state')!;
    await signInStart(request(`/api/me/apps/${connection.id}/sign-in?redirectUrl=${encodeURIComponent('http://localhost/admin')}`), params({ connectionId: connection.id }));
    const stale = await back(older);
    expect(stale.headers.get('location')).toContain('message=sign_in_expired');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('two sign-ins begun at the same moment leave a ticket and a number that belong to one of them, so exactly one can finish', async () => {
    const connection = await newOAuthApp(sara);
    await approveAgain(sara, connection.id);
    mockUser.current = { id: sara };
    const start = async () => new URL((await (await signInStart(request(`/api/me/apps/${connection.id}/sign-in?redirectUrl=${encodeURIComponent('http://localhost/admin')}`), params({ connectionId: connection.id }))).json()).authorizeUrl).searchParams.get('state')!;
    // The first one's write that moves the number up is slow, so the second begins and writes in the middle of it
    const real = prisma.appConnection.update.bind(prisma.appConnection) as unknown as (args: { data?: Record<string, unknown> }) => Promise<unknown>;
    let slowed = false;
    const spy = jest.spyOn(prisma.appConnection, 'update').mockImplementation(((args: { data?: Record<string, unknown> }) => {
      if (!slowed && args?.data?.signInGeneration) {
        slowed = true;
        return new Promise((resolve) => setTimeout(resolve, 200)).then(() => real(args));
      }
      return real(args);
    }) as never);
    let states: string[] = [];
    try {
      states = await Promise.all([start(), start()]);
    } finally {
      spy.mockRestore();
    }
    global.fetch = jest.fn(async () => new Response(JSON.stringify({ access_token: 'signed-in', refresh_token: 'r', expires_in: 3600 }), { status: 200 })) as unknown as typeof fetch;
    const back = (s: string) => signInReturn(request(`${returnPath(s)}?code=abc&state=${encodeURIComponent(s)}`));
    const answers = [];
    for (const state of states) answers.push((await back(state)).headers.get('location') ?? '');
    expect(answers.filter((location) => location.includes('oauth=success'))).toHaveLength(1);
  });

  it('an older sign-in still being exchanged when a newer one begins and finishes never writes its tokens over the newer one', async () => {
    const connection = await newOAuthApp(sara);
    await approveAgain(sara, connection.id);
    mockUser.current = { id: sara };
    const start = async () => new URL((await (await signInStart(request(`/api/me/apps/${connection.id}/sign-in?redirectUrl=${encodeURIComponent('http://localhost/admin')}`), params({ connectionId: connection.id }))).json()).authorizeUrl).searchParams.get('state')!;
    const back = (s: string) => signInReturn(request(`${returnPath(s)}?code=abc&state=${encodeURIComponent(s)}`));
    const tokens = (access: string) => new Response(JSON.stringify({ access_token: access, refresh_token: `r-${access}`, expires_in: 3600 }), { status: 200 });
    // The first sign-in's token request is slow: it waits until the test lets it go
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    global.fetch = jest.fn(async () => {
      calls += 1;
      if (calls === 1) {
        await gate;
        return tokens('older');
      }
      return tokens('newer');
    }) as unknown as typeof fetch;
    const older = back(await start());
    for (let wait = 0; wait < 100 && calls === 0; wait++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
    // A newer sign-in begins, and finishes first
    const newer = await back(await start());
    expect(newer.headers.get('location')).toContain('oauth=success');
    release();
    const late = await older;
    // The older one is refused, and what is stored is the newer one's
    expect(late.headers.get('location')).toContain('message=sign_in_expired');
    expect(JSON.parse(decryptApiKey((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).authConfig!))).toMatchObject({ accessToken: 'newer', refreshToken: 'r-newer' });
  });

  it('refuses a return that carries someone else’s sign-in for a person’s connection', async () => {
    const connection = await newOAuthApp(sara);
    await approveAgain(sara, connection.id);
    mockUser.current = { id: omar };
    // omar cannot even start it
    const refused = await signInStart(request(`/api/me/apps/${connection.id}/sign-in`), params({ connectionId: connection.id }));
    expect(refused.status).toBe(404);
    // a state made for omar naming sara’s connection is refused at the return, before any code is spent
    const nonce = await newSignInNonce(connection.id);
    const state = encryptApiKey(JSON.stringify({ botId: '', serverId: '', connectionId: connection.id, nonce, personId: omar, redirectUrl: 'http://localhost/admin', exp: Math.floor(Date.now() / 1000) + 600 }));
    global.fetch = jest.fn() as unknown as typeof fetch;
    const res = await signInReturn(request(`/api/oauth/mcp-callback?code=abc&state=${encodeURIComponent(state)}`));
    expect(res.headers.get('location')).toContain('message=server_not_found');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  /* ----------------------------- a sign-in lost ----------------------------- */

  it('shows a lost sign-in on the connection, tells its owner once for the Brick, and one reconnect clears it for every Brick', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'token', expiresAt: nowSeconds() + 3600 });
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    const b = (await grantToBrick(sara, connection.id, saraStudio))!;
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401 })).toEqual({ changed: true });
    const lost = await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(lost.signInLostAt).not.toBeNull();
    expect(lost.signInLostStatus).toBe(401);
    // the other Brick sees the same through the connection
    const seen = effectiveServer(await prisma.botMcpServer.findUniqueOrThrow({ where: { id: b.id }, include: WITH_CONNECTION }));
    expect(seen.signInLostAt).toEqual(lost.signInLostAt);
    // the owner is told, for each Brick that uses it
    const notices = await prisma.userNotice.findMany({ where: { userId: sara, kind: 'tool-signin', dismissedAt: null } });
    expect(notices).toHaveLength(2);
    expect(await prisma.userNotice.count({ where: { userId: omar } })).toBe(0);
    // the same report again changes nothing
    expect(await reportToolSignIn(saraStudio, b.id, { state: 'expired', status: 401 })).toEqual({ changed: false });

    await markConnectionReconnected(connection.id, sara);
    const back = await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(back).toMatchObject({ signInLostAt: null, signInLostStatus: null, connectedById: sara });
    expect(await prisma.userNotice.count({ where: { userId: sara, kind: 'tool-signin', dismissedAt: null } })).toBe(0);
  });

  it('keeps a failure seen before a reconnect from marking the app lost again', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'token', expiresAt: nowSeconds() + 3600 });
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    const seenAt = new Date(Date.now() - 5000);
    await markConnectionReconnected(connection.id, sara);
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at: seenAt })).toEqual({ changed: false });
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).signInLostAt).toBeNull();
  });

  it('a success of the old key does not clear a refusal of the key that replaced it', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'token', expiresAt: nowSeconds() + 3600 });
    await prisma.appConnection.update({ where: { id: connection.id }, data: { keyVersion: 4, signInLostAt: new Date(Date.now() - 60_000), signInLostStatus: 401 } });
    const real = prisma.appConnection.findUnique.bind(prisma.appConnection);
    const spy = jest.spyOn(prisma.appConnection, 'findUnique').mockImplementationOnce(((args: never) =>
      real(args).then(async (row) => {
        // The owner replaces the key, and its first call is refused, between the read and the write
        await prisma.appConnection.update({ where: { id: connection.id }, data: { keyVersion: 5, signInLostAt: new Date(Date.now() - 1_000), signInLostStatus: 403 } });
        return row;
      })) as never);
    await reportKeyWorked(connection.id, 4);
    spy.mockRestore();
    expect(await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).toMatchObject({ keyVersion: 5, signInLostStatus: 403 });
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).signInLostAt).not.toBeNull();
  });

  it('every good call of the key is written down, even when nothing was lost, so a refusal seen between two good calls that reports late never marks the key lost', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'token', expiresAt: nowSeconds() + 3600 });
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    const first = new Date(Date.now() - 5_000);
    const refusedAt = new Date(Date.now() - 3_000);
    const second = new Date(Date.now() - 1_000);
    await reportKeyWorked(connection.id, 1, first);
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).lastWorkedAt).toEqual(first);
    // Another good call a moment later is written too: the refusal that came between them is older than the newest good call
    await reportKeyWorked(connection.id, 1, second);
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).lastWorkedAt).toEqual(second);
    // Reported after both: old news
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at: refusedAt })).toEqual({ changed: false });
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).signInLostAt).toBeNull();
    // A refusal seen after the newest good call is a loss
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at: new Date() })).toEqual({ changed: true });
    // A good call that is older than what is written never moves it back
    await reportKeyWorked(connection.id, 1, new Date(second.getTime() - 500));
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).lastWorkedAt).toEqual(second);
  });

  it('a refusal seen within a minute of a good call is never dropped: right after a good call, between good calls, late after a later good call, and on every call', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'token', expiresAt: nowSeconds() + 3600 });
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    const row = () => prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } });
    const reset = () => prisma.appConnection.update({ where: { id: connection.id }, data: { signInLostAt: null, signInLostStatus: null, lastWorkedAt: null, noAnswerAt: null, reconnectedAt: null } });
    const t0 = Date.now() - 50_000;
    const at = (seconds: number) => new Date(t0 + seconds * 1000);

    // 1. A refusal just after a good call (a few seconds, well inside the minute) is a loss at once: it is not held back for a minute
    await reportKeyWorked(connection.id, 1, at(0));
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at: at(5) })).toEqual({ changed: true });
    expect(await row()).toMatchObject({ signInLostAt: at(5), signInLostStatus: 401 });

    // 2. A key failing on every call: the first refusal marks it, the next ones change nothing and the mark stays on the first
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at: at(6) })).toEqual({ changed: false });
    expect((await row()).signInLostAt).toEqual(at(5));

    // 3. A good call after that clears it at once, however close
    await reportKeyWorked(connection.id, 1, at(8));
    expect(await row()).toMatchObject({ signInLostAt: null, lastWorkedAt: at(8) });

    // 4. A refusal between two good calls that is reported after the second is old news, though it was inside the minute of both
    await reset();
    await reportKeyWorked(connection.id, 1, at(10));
    await reportKeyWorked(connection.id, 1, at(20));
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at: at(15) })).toEqual({ changed: false });
    expect((await row()).signInLostAt).toBeNull();

    // 5. The same refusal reported BEFORE the second good call is a loss, and the second good call clears it
    await reset();
    await reportKeyWorked(connection.id, 1, at(10));
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at: at(15) })).toEqual({ changed: true });
    await reportKeyWorked(connection.id, 1, at(20));
    expect((await row()).signInLostAt).toBeNull();

    // 6. A late refusal of a call made before a good one that is already written down (many calls ago) is old news
    await reportKeyWorked(connection.id, 1, at(40));
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 403, at: at(12) })).toEqual({ changed: false });
    expect((await row()).signInLostAt).toBeNull();

    // 7. A key that refuses now and then between good calls: each refusal is a loss until the next good call, and none stays after a good call that follows it
    await reset();
    await reportKeyWorked(connection.id, 1, at(0));
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at: at(2) })).toEqual({ changed: true });
    await reportKeyWorked(connection.id, 1, at(3));
    expect((await row()).signInLostAt).toBeNull();
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at: at(4) })).toEqual({ changed: true });
    await reportKeyWorked(connection.id, 1, at(5));
    expect((await row()).signInLostAt).toBeNull();

    // 8. Two no-answers behave the same: the first is kept, a good call after it clears it, one before a later good call is old news
    await reset();
    await reportKeyWorked(connection.id, 1, at(0));
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'no-answer', at: at(5) })).toEqual({ changed: true });
    expect((await row()).noAnswerAt).toEqual(at(5));
    await reportKeyWorked(connection.id, 1, at(6));
    expect((await row()).noAnswerAt).toBeNull();
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'no-answer', at: at(5.5) })).toEqual({ changed: false });
    expect((await row()).noAnswerAt).toBeNull();
  });

  it('a key that fails soon after a good call is marked at once: a refusal 30 seconds after the last good call is a loss, and a no-answer is the same', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'token', expiresAt: nowSeconds() + 3600 });
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    const row = () => prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } });
    const worked = new Date(Date.now() - 40_000);
    await reportKeyWorked(connection.id, 1, worked);
    // Inside the minute of the good call, newer than it: marked (an old refusal that reports late is another matter, tested above)
    const refused = new Date(worked.getTime() + 30_000);
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at: refused })).toEqual({ changed: true });
    expect(await row()).toMatchObject({ signInLostAt: refused, signInLostStatus: 401 });
    // A good call after it heals; a no-answer 30 seconds later is marked too
    const healed = new Date(refused.getTime() + 5_000);
    await reportKeyWorked(connection.id, 1, healed);
    expect(await row()).toMatchObject({ signInLostAt: null, lastWorkedAt: healed });
    const silent = new Date(healed.getTime() + 3_000);
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'no-answer', at: silent })).toEqual({ changed: true });
    expect((await row()).noAnswerAt).toEqual(silent);
  });

  it('a key that refuses, works, refuses is marked each time a refusal is newer than the last good call, and a late report of an earlier refusal changes nothing', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'token', expiresAt: nowSeconds() + 3600 });
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    const row = () => prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } });
    const t0 = Date.now() - 50_000;
    const at = (seconds: number) => new Date(t0 + seconds * 1000);
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at: at(0) })).toEqual({ changed: true });
    await reportKeyWorked(connection.id, 1, at(10));
    expect((await row()).signInLostAt).toBeNull();
    // Refused again after the good call: marked again
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at: at(20) })).toEqual({ changed: true });
    await reportKeyWorked(connection.id, 1, at(30));
    expect((await row()).signInLostAt).toBeNull();
    // A refusal of a call made at 25 s, reported only now (after the good call of 30 s): old news
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at: at(25) })).toEqual({ changed: false });
    expect((await row()).signInLostAt).toBeNull();
    // And a refusal after the good call of 30 s is marked again
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at: at(40) })).toEqual({ changed: true });
  });

  it('a refusal saved between the read of a good call and its write is cleared by it, not left standing beside the newer success', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'token', expiresAt: nowSeconds() + 3600 });
    await grantToBrick(sara, connection.id, saraBrick);
    const real = prisma.appConnection.findUnique.bind(prisma.appConnection);
    const refusedAt = new Date(Date.now() - 2_000);
    const spy = jest.spyOn(prisma.appConnection, 'findUnique').mockImplementationOnce(((args: never) =>
      real(args).then(async (row) => {
        // The connection reads as not lost; a delayed refusal of an earlier call is saved before the good call writes
        await prisma.appConnection.update({ where: { id: connection.id }, data: { signInLostAt: refusedAt, signInLostStatus: 401 } });
        return row;
      })) as never);
    await reportKeyWorked(connection.id, 1, new Date(Date.now() - 500));
    spy.mockRestore();
    expect(await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).toMatchObject({ signInLostAt: null, signInLostStatus: null });
  });

  it('finishes the rest of the cards of an outage even when one card for it was dismissed by its person: the retry makes no second card and undoes nothing', async () => {
    const earlier = new Date(Date.now() - 20_000);
    const later = new Date(Date.now() - 10_000);
    // Omar (the universe's owner) may be told; Sara made the bot but may no longer manage its tools
    const down = await prisma.botMcpServer.create({ data: { botId: roomBot, name: 'Omar tool', serverUrl: 'https://omar.example.com/mcp', authType: 'bearer', connectedById: omar, signInLostAt: later, signInLostStatus: 401 } });
    const key = (at: Date) => `tool-signin:${roomBot}:${at.toISOString()}`;
    // Omar dismissed his card for this very outage; Sara still has an open card of an earlier one that must now come down
    await prisma.userNotice.create({ data: { userId: omar, kind: 'tool-signin', dedupeKey: key(later), title: 'Dismissed', body: 'old', badge: 'Down', dismissedAt: new Date() } });
    await prisma.userNotice.create({ data: { userId: sara, kind: 'tool-signin', dedupeKey: key(earlier), title: 'Open', body: 'old', badge: 'Down' } });
    const { syncToolSignInNotices } = await import('@/lib/tool-signin');
    expect(await syncToolSignInNotices(roomBot, { serverId: down.id, at: later })).toBe(true);
    // Sara's card came down in the same step that met Omar's dismissed one (it is not undone while the step is told as done)
    expect((await prisma.userNotice.findFirstOrThrow({ where: { userId: sara, kind: 'tool-signin' } })).dismissedAt).not.toBeNull();
    // Omar has no second card for the outage he dismissed
    expect(await prisma.userNotice.count({ where: { userId: omar, kind: 'tool-signin', dismissedAt: null } })).toBe(0);
    expect(await prisma.userNotice.count({ where: { userId: omar, kind: 'tool-signin' } })).toBe(1);
  });

  it('a good call is ordered by when its request went out: a refusal of a request sent after it stays a loss even if the good answer came back later', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'token', expiresAt: nowSeconds() + 3600 });
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    const goodSentAt = new Date(Date.now() - 5_000);
    const refusedSentAt = new Date(Date.now() - 3_000);
    // The good call (sent first) answers after the refused one (sent second) has been reported, and is written down at its send time
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at: refusedSentAt })).toEqual({ changed: true });
    await reportKeyWorked(connection.id, 1, goodSentAt);
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).signInLostAt).toEqual(refusedSentAt);
    // The same two the other way round: a refusal reported after a good call sent later is old news
    await prisma.appConnection.update({ where: { id: connection.id }, data: { signInLostAt: null, signInLostStatus: null, lastWorkedAt: null } });
    await reportKeyWorked(connection.id, 1, refusedSentAt);
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at: goodSentAt })).toEqual({ changed: false });
  });

  it('makes no card for an outage that is no longer the current one, and a card that is already there never undoes the rest of the sync', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'token', expiresAt: nowSeconds() + 3600 });
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    const at = new Date(Date.now() - 1_000);
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at })).toEqual({ changed: true });
    await prisma.userNotice.deleteMany({ where: { userId: sara, kind: 'tool-signin' } });
    // A sync that was told of an earlier outage of the same tool (it was connected again and went down again since) makes no card for it
    expect(await syncToolSignInNotices(saraBrick, { serverId: a.id, at: new Date(at.getTime() - 3_600_000) })).toBe(true);
    expect(await prisma.userNotice.count({ where: { userId: sara, kind: 'tool-signin' } })).toBe(0);
    // A card of this very outage that the person dismissed is there already: the sync finds it, makes nothing, and still does its other work
    // (here an open card of somebody who can no longer be told is taken down)
    await prisma.userNotice.create({ data: { userId: sara, kind: 'tool-signin', dedupeKey: `tool-signin:${saraBrick}:${at.toISOString()}`, title: 'old', body: 'old', badge: 'x', dismissedAt: new Date(), data: {} } });
    const strayKey = `tool-signin:${saraBrick}:${new Date(at.getTime() - 5_000).toISOString()}`;
    await prisma.userNotice.create({ data: { userId: omar, kind: 'tool-signin', dedupeKey: strayKey, title: 'stray', body: 'stray', badge: 'x', data: {} } });
    expect(await syncToolSignInNotices(saraBrick, { serverId: a.id, at })).toBe(true);
    expect(await prisma.userNotice.count({ where: { userId: sara, kind: 'tool-signin', dismissedAt: null } })).toBe(0);
    expect((await prisma.userNotice.findFirstOrThrow({ where: { userId: omar, dedupeKey: strayKey } })).dismissedAt).not.toBeNull();
  });

  it('finishes the cards of a loss on the next report when the lookup of the Bricks failed after the loss was saved, without making a card the person dismissed', async () => {
    const connection = await newOAuthApp(sara, { accessToken: 'token', expiresAt: nowSeconds() + 3600 });
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    const lookup = jest.spyOn(prisma.botMcpServer, 'findMany').mockRejectedValueOnce(new Error('connection reset'));
    const silenced = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const at = new Date();
    try {
      // The loss is saved and said; the cards could not follow
      expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at })).toEqual({ changed: true });
    } finally {
      lookup.mockRestore();
      silenced.mockRestore();
    }
    const pending = await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(pending.signInLostAt).not.toBeNull();
    expect(pending.noticesPendingAt).not.toBeNull();
    expect(await prisma.userNotice.count({ where: { userId: sara, kind: 'tool-signin', dismissedAt: null } })).toBe(0);
    // The same report again changes nothing in the state, and finishes the cards
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at })).toEqual({ changed: false });
    expect(await prisma.userNotice.count({ where: { userId: sara, kind: 'tool-signin', dismissedAt: null } })).toBe(1);
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).noticesPendingAt).toBeNull();
    // The person dismisses it; a later report of the same loss never makes it again
    await prisma.userNotice.updateMany({ where: { userId: sara, kind: 'tool-signin' }, data: { dismissedAt: new Date() } });
    await prisma.appConnection.update({ where: { id: connection.id }, data: { noticesPendingAt: new Date() } });
    await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401, at });
    expect(await prisma.userNotice.count({ where: { userId: sara, kind: 'tool-signin', dismissedAt: null } })).toBe(0);
  });

  it('the app’s own sign-in return clears the connection’s lost sign-in and the cards of every Brick that uses it', async () => {
    const connection = await newOAuthApp(sara);
    await approveAgain(sara, connection.id);
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    await grantToBrick(sara, connection.id, saraStudio);
    expect(await reportToolSignIn(saraBrick, a.id, { state: 'expired', status: 401 })).toEqual({ changed: true });
    expect(await prisma.userNotice.count({ where: { userId: sara, kind: 'tool-signin', dismissedAt: null } })).toBe(2);
    mockUser.current = { id: sara };
    const started = await (await signInStart(request(`/api/me/apps/${connection.id}/sign-in?redirectUrl=${encodeURIComponent('http://localhost/admin')}`), params({ connectionId: connection.id }))).json();
    const state = new URL(started.authorizeUrl).searchParams.get('state')!;
    global.fetch = jest.fn(async () => new Response(JSON.stringify({ access_token: 'signed-in', refresh_token: 'r', expires_in: 3600 }), { status: 200 })) as unknown as typeof fetch;
    const back = await signInReturn(request(`${returnPath(state)}?code=abc&state=${encodeURIComponent(state)}`));
    expect(back.headers.get('location')).toContain('oauth=success');
    expect(await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).toMatchObject({ signInLostAt: null, signInLostStatus: null, noAnswerAt: null, noticesPendingAt: null, connectedById: sara });
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).reconnectedAt).not.toBeNull();
    expect(await prisma.userNotice.count({ where: { userId: sara, kind: 'tool-signin', dismissedAt: null } })).toBe(0);
  });

  it('refuses to sign a grant in on its own: its connection does', async () => {
    const connection = await newOAuthApp(sara);
    const a = (await grantToBrick(sara, connection.id, saraBrick))!;
    // a state naming only the grant, as a forged return would, finds no bot server to sign in
    const state = encryptApiKey(JSON.stringify({ botId: saraBrick, serverId: a.id, personId: sara, redirectUrl: 'http://localhost/admin', exp: Math.floor(Date.now() / 1000) + 600 }));
    global.fetch = jest.fn() as unknown as typeof fetch;
    const res = await signInReturn(request(`/api/oauth/mcp-callback?code=abc&state=${encodeURIComponent(state)}`));
    expect(res.headers.get('location')).toContain('message=server_not_found');
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

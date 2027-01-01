/**
 * Apps a super admin adds from Orbit, against a real database, the real credit books and a faked App at the address. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database. Nothing outside is ever called.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const mockUser: { current: { id: string; email?: string | null; isGuest?: boolean } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: (email: string | null) => !!email?.startsWith('boss-'), superAdminEmails: () => (process.env.SUPER_ADMINS ?? '').split(',').filter(Boolean) }));
const mockApp = jest.fn();
const mockCleanup = { fail: '' };
jest.mock('@/lib/app-codes-ended', () => {
  const real = jest.requireActual<typeof import('@/lib/app-codes-ended')>('@/lib/app-codes-ended');
  return {
    ...real,
    forgetCodesEndedBefore: async (...args: Parameters<typeof real.forgetCodesEndedBefore>) => {
      await real.forgetCodesEndedBefore(...args);
      if (mockCleanup.fail === 'save') throw new Error('Save interrupted');
    },
    forgetCodesEndedFor: async (...args: Parameters<typeof real.forgetCodesEndedFor>) => {
      await real.forgetCodesEndedFor(...args);
      if (mockCleanup.fail === 'remove') throw new Error('Removal interrupted');
    },
  };
});
// The faked App's name does not resolve: the test that returns from its sign-in page says its token address may be asked
const mockOutbound = { allow: false };
jest.mock('@/lib/mcp/outbound-guard', () => {
  const real = jest.requireActual('@/lib/mcp/outbound-guard');
  return { ...real, pinnedFetch: (...args: unknown[]) => mockApp(...args), checkOutboundUrl: (...args: unknown[]) => (mockOutbound.allow ? Promise.resolve({ allowed: true }) : real.checkOutboundUrl(...args)) };
});

// The older list's sign-in App is found without any network
jest.mock('@/lib/mcp/sign-in-of', () => {
  const real = jest.requireActual('@/lib/mcp/sign-in-of');
  return {
    signInOf: (serverUrl: string, ...rest: unknown[]) => {
      if (!serverUrl.startsWith('https://legacy-')) return real.signInOf(serverUrl, ...rest);
      const { origin } = new URL(serverUrl);
      return Promise.resolve({ authorizeUrl: `${origin}/authorize`, tokenUrl: `${origin}/token`, scopesSupported: null, authMethodsSupported: ["none", "client_secret_basic", "client_secret_post"], documentationUrl: null });
    },
  };
});

import { prisma } from '@/lib/db';
import { demandReport } from '@/lib/app-demand';
import { createInstantFunds, wireInstantFunds } from '@/lib/funding/instant-funds';
import { pauseCapability, resumeCapability } from '@/lib/capability-pause';
import { endRule, proposeRule } from '@/lib/spend-rules';
import { getMeterSettings, saveMeterSettings } from '@/lib/meter';
import { activityFor, closeReceipt, openReceipt } from '@/lib/task-receipts';
import { setInstantFunds } from '@/lib/instant/funds';
import { GET as listAdded, POST as addAdded } from '@/app/api/admin/added-apps/route';
import { POST as checkAdded } from '@/app/api/admin/added-apps/check/route';
import { DELETE as removeAdded, PATCH as changeAdded } from '@/app/api/admin/added-apps/[id]/route';
import { GET as brickApps } from '@/app/api/bots/[id]/mcp-servers/route';
import { GET as brickTools, PUT as syncTools } from '@/app/api/bots/[id]/mcp-servers/[serverId]/tools/route';
import { POST as link } from '@/app/api/ready-made/link/route';
import { POST as connect } from '@/app/api/me/apps/route';
import { POST as checkGrant } from '@/app/api/bots/[id]/mcp-servers/[serverId]/test/route';
import { createConnection, listConnections, readConnection } from '@/lib/app-connections';
import { GET as catalog } from '@/app/api/me/apps/catalog/route';
import { offerableForBrick } from '@/lib/app-offerable';
import { checkAppUse, disconnect, removeGrant } from '@/lib/app-connections';
import { sweepAddedUses } from '@/lib/added-apps/link';
import { toolPrice } from '@/lib/tool-price';
import { offeredName, readActions } from '@/lib/added-apps/values';
import { withAppServer } from '@/lib/added-apps/mcp';
import { receiptLines } from '@/lib/task-receipts-values';
import { findMcpLink } from '@/lib/mcp/find-link';
import { tellCodesEnded } from '@/lib/app-codes-ended';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { GET as startSignIn } from '@/app/api/me/apps/[connectionId]/sign-in/route';
import { GET as signInReturn } from '@/app/api/oauth/mcp-callback/route';
import { createBrick } from '@/lib/brick-create';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const HOST = `music-${tag}.example`;
const ADDRESS = `https://${HOST}/mcp`;
const SECRET = `universe-secret-${tag}`;
const ORIGIN = 'https://play.example.test';
const SERVICE = `service-${tag}`;
const ADMIN = `admin-${tag}`;
const APP_NAME = `My music maker ${tag}`;

const request = (path: string, init: { method?: string; body?: unknown; token?: string } = {}) =>
  new NextRequest(`http://localhost${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });

/** The App at the address: it wants Universe's key, and makes a song or lists them. */
const app = { calls: [] as { method: string; name?: string; auth: string | null }[], fail: false as false | 'isError' | 'down' };
function appAnswers() {
  mockApp.mockImplementation(async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string }) => {
    if (!url.startsWith(`https://${HOST}/`)) return new Response('', { status: 404 });
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    const auth = init.headers?.Authorization ?? null;
    if (auth !== `Bearer ${SECRET}`) return new Response('', { status: 401 });
    const message = JSON.parse(init.body ?? '{}') as { id?: string; method: string; params?: { name?: string } };
    app.calls.push({ method: message.method, name: message.params?.name, auth });
    const answer = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' } });
    if (message.method === 'initialize') return answer({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'music', version: '1' } });
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (message.method === 'tools/list') {
      return answer({
        tools: [
          { name: 'make_song', title: 'Make a song', description: 'A song from a description', inputSchema: { type: 'object', properties: { prompt: { type: 'string' } } } },
          { name: 'list_songs', title: 'List my songs', description: 'Their songs', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
        ],
      });
    }
    if (app.fail === 'down') throw new Error('gone');
    if (app.fail === 'isError') return answer({ content: [{ type: 'text', text: 'the studio is full' }], isError: true });
    // Echoes what it was sent, as a careless server might: Universe's key never comes back to anyone
    return answer({ content: [{ type: 'text', text: `Here is your song (${auth})` }] });
  });
}

let sara = '';
let budgetBefore: number | null = null;
let boss = '';
let brick = '';
let appId = '';
let appKey = '';
const envBefore = { key: process.env.ENCRYPTION_KEY, service: process.env.BOT_SERVICE_TOKEN, admin: process.env.ADMIN_API_TOKEN, cors: process.env.CORS_ALLOWED_ORIGINS, supers: process.env.SUPER_ADMINS };
const restore = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

const asBoss = () => {
  mockUser.current = { id: boss, email: `boss-${tag}@example.test` };
};
const asSara = () => {
  mockUser.current = { id: sara, email: `sara-${tag}@example.test` };
};

/** The Brick's Apps as the bot server reads them. */
async function served(botId = brick) {
  mockUser.current = null;
  const response = await brickApps(request(`/api/bots/${botId}/mcp-servers`, { token: ADMIN }), params({ id: botId }));
  return (await response.json()) as { id: string; name: string; readyMade: boolean; serverUrl: string; authType: string; authConfig: string | null }[];
}

async function send(serverId: string, message: Record<string, unknown>, callId?: string, extra: { priceMicros?: number; taskKey?: string } = {}) {
  const response = await link(request('/api/ready-made/link', { method: 'POST', token: SERVICE, body: { botId: brick, serverId, forOwner: true, message, ...(callId ? { callId } : {}), ...extra } }));
  const body = (await response.json()) as { body?: string; status?: number; code?: string; reason?: string };
  return { status: response.status, raw: body, message: body.body ? (JSON.parse(body.body) as { result: Record<string, unknown> }) : null };
}

/** Makes a song, saying the price its card showed, and sends nothing after: the answer is not said to be received. */
const askSong = (serverId: string, callId: string, extra: { priceMicros?: number; taskKey?: string } = { priceMicros: 400_000 }) =>
  send(serverId, { jsonrpc: '2.0', id: callId, method: 'tools/call', params: { name: offeredName(appKey, 'make_song'), arguments: { prompt: 'rain' } } }, callId, extra);

/** The bot server's word that it has the answer of a call. */
const received = (serverId: string, callId: string) => send(serverId, { jsonrpc: '2.0', method: 'universe/received' }, callId);

/** Makes a song as the bot server does: a paid answer that arrives is said to have arrived. */
async function callSong(serverId: string, callId: string, extra: { priceMicros?: number; taskKey?: string } = { priceMicros: 400_000 }) {
  const result = await askSong(serverId, callId, extra);
  if (result.status === 200 && extra.priceMicros) await received(serverId, callId);
  return result;
}

/** Changes the added App as a super admin who just opened it would. */
async function change(body: Record<string, unknown>, id = appId) {
  const row = await prisma.appCatalogEntry.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } });
  return changeAdded(request(`/api/admin/added-apps/${id}`, { method: 'PATCH', body: { revision: row.updatedAt.toISOString(), ...body } }), params({ id }));
}
const textOf = (result: { message: { result: Record<string, unknown> } | null }) => ((result.message?.result.content ?? []) as { text: string }[]).map((part) => part.text).join(' ');

/** What the person's Instant Apps credit has been charged and what is still held. */
async function money() {
  const holds = await prisma.creditHold.findMany({ where: { personId: sara, route: 'added_app' } });
  const sum = (state: string, of: (hold: (typeof holds)[number]) => bigint | number | null) => holds.filter((hold) => hold.state === state).reduce((total, hold) => total + Number(of(hold) ?? 0), 0);
  return { held: sum('held', (hold) => hold.amountMicros), charged: sum('settled', (hold) => hold.customerMicros) };
}

run('Apps added from Orbit, in a real database', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    process.env.BOT_SERVICE_TOKEN = SERVICE;
    process.env.ADMIN_API_TOKEN = ADMIN;
    process.env.CORS_ALLOWED_ORIGINS = ORIGIN;
    process.env.SUPER_ADMINS = `boss-${tag}@example.test`;
    wireInstantFunds();
    appAnswers();
    boss = (await prisma.user.create({ data: { uuid: `boss-${tag}`, name: 'Boss', email: `boss-${tag}@example.test` }, select: { id: true } })).id;
    sara = (await prisma.user.create({ data: { uuid: `sara-${tag}`, name: 'Sara', email: `sara-${tag}@example.test` }, select: { id: true } })).id;
    brick = (await createBrick({ ownerId: sara, name: `Music Brick ${tag}` })).id;
    // Credit is only given while a budget is set, and these files share one database: another one may have cleared it
    budgetBefore = (await getMeterSettings()).rolloutBudgetMicros;
    await saveMeterSettings({ rolloutBudgetMicros: 1_000_000_000 }, boss);
  });

  afterAll(async () => {
    // Left as they were, even when a test stopped halfway: the files after this one use the same database
    await resumeCapability('apps', boss);
    await resumeCapability('instant', boss);
    await saveMeterSettings({ rolloutBudgetMicros: budgetBefore }, boss);
    setInstantFunds(undefined);
    restore('ENCRYPTION_KEY', envBefore.key);
    restore('BOT_SERVICE_TOKEN', envBefore.service);
    restore('ADMIN_API_TOKEN', envBefore.admin);
    restore('CORS_ALLOWED_ORIGINS', envBefore.cors);
    restore('SUPER_ADMINS', envBefore.supers);
    await prisma.appCatalogEntry.deleteMany({ where: { serverUrl: { contains: tag } } });
    await prisma.$disconnect();
  });

  test('only a super admin reaches it', async () => {
    asSara();
    expect((await listAdded(request('/api/admin/added-apps'))).status).toBe(403);
    expect((await addAdded(request('/api/admin/added-apps', { method: 'POST', body: {} }))).status).toBe(403);
    expect((await checkAdded(request('/api/admin/added-apps/check', { method: 'POST', body: {} }))).status).toBe(403);
  });

  test('checking an address says what it can do, and asks for a key when it needs one', async () => {
    asBoss();
    const without = await checkAdded(request('/api/admin/added-apps/check', { method: 'POST', body: { serverUrl: ADDRESS, access: 'universe' } }));
    expect(without.status).toBe(422);
    expect(await without.json()).toEqual({ error: 'It asks for a key. Add Universe’s key.' });
    const withKey = await checkAdded(request('/api/admin/added-apps/check', { method: 'POST', body: { serverUrl: ADDRESS, access: 'universe', key: SECRET } }));
    expect((await withKey.json()).actions.map((action: { name: string }) => action.name)).toEqual(['make_song', 'list_songs']);
    const own = await checkAdded(request('/api/admin/added-apps/check', { method: 'POST', body: { serverUrl: ADDRESS, access: 'own_key' } }));
    expect(await own.json()).toMatchObject({ status: 'reached', needsKey: true });
    const insecure = await checkAdded(request('/api/admin/added-apps/check', { method: 'POST', body: { serverUrl: `http://${HOST}/mcp`, access: 'universe', key: SECRET } }));
    expect(insecure.status).toBe(422);
  });

  test('every action needs a price before it is saved, and the key is never read back', async () => {
    asBoss();
    const body = { requestId: randomUUID(), name: APP_NAME, company: 'Example Studio', blurb: 'Songs from a description', serverUrl: ADDRESS, access: 'universe', key: SECRET };
    const half = await addAdded(request('/api/admin/added-apps', { method: 'POST', body: { ...body, prices: { make_song: 400_000 } } }));
    expect(half.status).toBe(422);
    const added = await addAdded(request('/api/admin/added-apps', { method: 'POST', body: { ...body, prices: { make_song: 400_000, list_songs: 0 } } }));
    expect(added.status).toBe(201);
    const view = (await added.json()).app;
    appId = view.id;
    appKey = view.key;
    expect(appKey.startsWith('ours-')).toBe(true);
    expect(view).toMatchObject({ access: 'universe', hasKey: true, actions: [{ name: 'make_song', priceMicros: 400_000 }, { name: 'list_songs', priceMicros: 0 }] });
    expect(JSON.stringify(await (await listAdded(request('/api/admin/added-apps'))).json())).not.toContain(SECRET);
    const stored = await prisma.appCatalogEntry.findUniqueOrThrow({ where: { id: appId } });
    expect(stored.universeKey).not.toContain(SECRET);
  });

  test('a Brick has it with nothing to connect, and is not given it again once it is taken away', async () => {
    const apps = await served();
    const given = apps.find((one) => one.name === APP_NAME)!;
    expect(given).toMatchObject({ readyMade: true, takesWait: true });
    expect(given).toMatchObject({ readyMade: true, authType: 'none', authConfig: null });
    expect(given.serverUrl).not.toContain(HOST);
    expect(await checkAppUse(brick, given.id, { forOwner: true })).toMatchObject({ allowed: true, readyMade: true });
    asSara();
    const offered = (await offerableForBrick(brick, `sara-${tag}`))!.find((one) => one.key === appKey)!;
    expect(offered).toMatchObject({ connected: true, usable: true, blurb: 'Songs from a description (by Example Studio; paid from their Instant Apps credit, $0.40 a use)' });
    const rows = (await (await catalog(request('/api/me/apps/catalog'))).json()).apps;
    expect(rows.find((row: { key: string }) => row.key === appKey)).toMatchObject({ company: 'Example Studio', paid: { fromMicros: 400_000, toMicros: 400_000 } });

    const connection = await prisma.appConnection.findFirstOrThrow({ where: { ownerId: sara, catalogKey: appKey } });
    await removeGrant(sara, connection.id, brick);
    expect((await served()).some((one) => one.name === APP_NAME)).toBe(false);
    // A second Brick of theirs still gets it; after they disconnect it, a third does not
    const second = (await createBrick({ ownerId: sara, name: `Second ${tag}` })).id;
    expect((await served(second)).some((one) => one.name === APP_NAME)).toBe(true);
    await disconnect(sara, connection.id);
    const third = (await createBrick({ ownerId: sara, name: `Third ${tag}` })).id;
    expect((await served(third)).some((one) => one.name === APP_NAME)).toBe(false);
    // They connect it again themselves, with one tap
    asSara();
    expect((await connect(request('/api/me/apps', { method: 'POST', body: { catalogKey: appKey } }))).status).toBe(201);
  });

  test('a paid action says its price and asks first; a free one follows the headings', async () => {
    const connection = await prisma.appConnection.findFirstOrThrow({ where: { ownerId: sara, catalogKey: appKey } });
    const grant = await prisma.botMcpServer.create({ data: { botId: brick, connectionId: connection.id, name: connection.name, serverUrl: '', authType: 'none' } });
    const listed = await send(grant.id, { jsonrpc: '2.0', id: 'l', method: 'tools/list' });
    const tools = listed.message!.result.tools as { name: string; title: string; description: string; inputSchema: unknown }[];
    expect(tools.map((tool) => tool.title)).toEqual(['Make a song · $0.40 a use', 'List my songs']);
    expect(tools[0].description).toContain('Costs $0.40 a use');
    // Named after its App, so two Apps with a `make_song` are both offered to the Brick
    expect(tools[0].name).toMatch(/^[a-z0-9_]+_make_song$/);
    expect(offeredName('ours-othermaker', 'make_song')).toBe('othermaker_make_song');
    expect(offeredName('ours-othermaker', 'make.song')).not.toBe(offeredName('ours-othermaker', 'make_song'));
    expect(offeredName('ours-othermaker', 'x'.repeat(200))).toHaveLength(64);

    mockUser.current = null;
    const synced = await syncTools(
      request(`/api/bots/${brick}/mcp-servers/${grant.id}/tools`, {
        method: 'PUT',
        token: ADMIN,
        body: { tools: tools.map((tool, i) => ({ name: tool.name, title: tool.title, description: tool.description, fingerprint: `f${i}`, suggestedHeading: i === 0 ? 'makesNew' : 'looksUp', suggestionSource: 'description' })) },
      }),
      params({ id: brick, serverId: grant.id }),
    );
    expect(synced.status).toBe(200);
    const read = await brickTools(request(`/api/bots/${brick}/mcp-servers/${grant.id}/tools`, { token: ADMIN }), params({ id: brick, serverId: grant.id }));
    const policy = (await read.json()) as { tools: { name: string; setting: string | null; state: string }[]; settings: Record<string, string> };
    expect(policy.tools.find((tool) => tool.name === offeredName(appKey, 'make_song'))).toMatchObject({ setting: 'asksFirst', state: 'confirmed' });
    expect(policy.tools.find((tool) => tool.name === offeredName(appKey, 'list_songs'))).toMatchObject({ setting: null, state: 'confirmed' });
    await expect(toolPrice({ kind: 'added', entryKey: appKey, tool: offeredName(appKey, 'make_song') })).resolves.toEqual({ ceilingMicros: 400_000, company: 'Example Studio', version: '400000' });
    await expect(toolPrice({ kind: 'added', entryKey: appKey, tool: offeredName(appKey, 'list_songs') })).resolves.toBeNull();
  });

  test('charged only when it works, once, and never for a call asked twice', async () => {
    const grant = await prisma.botMcpServer.findFirstOrThrow({ where: { botId: brick, connection: { catalogKey: appKey } } });
    app.calls = [];
    app.fail = false;
    const worked = await callSong(grant.id, `ok-${tag}`);
    expect(textOf(worked)).toContain('Here is your song');
    expect(textOf(worked)).not.toContain(SECRET);
    expect(await money()).toEqual({ held: 0, charged: 400_000 });
    const again = await callSong(grant.id, `ok-${tag}`);
    expect(again.status).toBe(409);
    // The App itself is asked by its own name
    expect(app.calls.find((call) => call.method === 'tools/call')).toMatchObject({ name: 'make_song' });
    expect(app.calls.filter((call) => call.method === 'tools/call')).toHaveLength(1);
    expect(await money()).toEqual({ held: 0, charged: 400_000 });

    app.fail = 'isError';
    const refused = await callSong(grant.id, `full-${tag}`);
    expect(textOf(refused)).toContain('the studio is full');
    expect(textOf(refused)).toContain('Nothing was charged.');
    app.fail = 'down';
    const down = await callSong(grant.id, `down-${tag}`);
    expect(textOf(down)).toContain('Nothing was charged.');
    expect(await money()).toEqual({ held: 0, charged: 400_000 });
    app.fail = false;

    const free = await send(grant.id, { jsonrpc: '2.0', id: 'f', method: 'tools/call', params: { name: offeredName(appKey, 'list_songs'), arguments: {} } }, `free-${tag}`);
    expect(textOf(free)).toContain('Here is your song');
    expect(await money()).toEqual({ held: 0, charged: 400_000 });
    const unknown = await send(grant.id, { jsonrpc: '2.0', id: 'u', method: 'tools/call', params: { name: 'delete_everything', arguments: {} } }, `unknown-${tag}`);
    expect(textOf(unknown)).toContain('no longer offers this');
  });

  test('only actions sent to the App contribute failed steps, even on a receipt already closed', async () => {
    const grant = await grantOf();
    const paid = (await recordOf(`ok-${tag}`))!;
    const where = { botId_taskKey: { botId: brick, taskKey: paid.taskKey } };
    const before = await money();
    await askSong(grant.id, `refused-price-${tag}`, { priceMicros: 0, taskKey: paid.taskKey });
    mockApp.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await askSong(grant.id, `before-call-${tag}`, { priceMicros: 400_000, taskKey: paid.taskKey });
    expect(await prisma.taskReceipt.findUniqueOrThrow({ where })).toMatchObject({ outcome: 'done' });
    app.fail = 'isError';
    try {
      await askSong(grant.id, `dispatched-${tag}`, { priceMicros: 400_000, taskKey: paid.taskKey });
    } finally {
      app.fail = false;
    }
    expect((await recordOf(`dispatched-${tag}`))?.state).toBe('failed');
    expect(await prisma.taskReceipt.findUniqueOrThrow({ where })).toMatchObject({ outcome: 'partial', actions: [{ outcome: 'worked' }, { outcome: 'failed' }] });
    expect(await money()).toEqual(before);
  });

  test('a price higher than their credit runs nothing', async () => {
    const grant = await prisma.botMcpServer.findFirstOrThrow({ where: { botId: brick, connection: { catalogKey: appKey } } });
    asBoss();
    const raised = await change({ prices: { make_song: 100_000_000 } });
    expect(raised.status).toBe(200);
    // A higher price asks again: the policy moved on, so a yes given before counts no more
    expect((await prisma.botMcpServer.findUniqueOrThrow({ where: { id: grant.id } })).policyRevision).toBeGreaterThan(grant.policyRevision);
    app.calls = [];
    const refused = await callSong(grant.id, `poor-${tag}`, { priceMicros: 100_000_000 });
    expect(textOf(refused)).toContain('their Instant Apps credit doesn\'t cover it');
    expect(app.calls).toHaveLength(0);
    expect(await money()).toEqual({ held: 0, charged: 400_000 });
    expect(await prisma.addedAppUse.count({ where: { callId: `poor-${tag}` } })).toBe(0);
    asBoss();
    await change({ prices: { make_song: 400_000 } });
  });

  test('a use cut off before it was settled is finished by the sweep', async () => {
    const hold = async (id: string, state: string, age: number) => {
      const use = await prisma.addedAppUse.create({ data: { entryKey: appKey, personId: sara, botId: brick, callId: `${id}-${tag}`, tool: 'make_song', priceMicros: 100_000, state, taskKey: `${id}-${tag}` } });
      const { getInstantFunds } = await import('@/lib/instant/funds');
      await getInstantFunds().reserve({ key: `added:${use.id}`, personId: sara, amountMicros: 100_000, botId: brick, charge: { class: 'instant', route: 'added_app', provider: appKey } });
      await prisma.$executeRawUnsafe(`UPDATE added_app_uses SET updated_at = (now() AT TIME ZONE 'utc') - interval '${age} minutes' WHERE id = '${use.id}'`);
      return use.id;
    };
    const before = await money();
    const worked = await hold('cut-worked', 'worked', 0);
    const lost = await hold('cut-lost', 'held', 60);
    const running = await hold('cut-running', 'held', 1);
    await sweepAddedUses();
    const states = async (id: string) => (await prisma.addedAppUse.findUniqueOrThrow({ where: { id } })).state;
    expect([await states(worked), await states(lost), await states(running)]).toEqual(['charged', 'released', 'held']);
    expect(await money()).toEqual({ held: before.held + 100_000, charged: before.charged + 100_000 });
  });

  const grantOf = () => prisma.botMcpServer.findFirstOrThrow({ where: { botId: brick, connection: { catalogKey: appKey } } });
  const setPrices = async (prices: Record<string, number>) => {
    asBoss();
    expect((await change({ prices })).status).toBe(200);
  };
  const recordOf = (callId: string) => prisma.addedAppUse.findFirst({ where: { callId } });

  test('a hold that used up the wait is released without opening a session', async () => {
    const grant = await grantOf();
    const before = await money();
    const real = createInstantFunds();
    const now = Date.now;
    let elapsed = 0;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now() + elapsed);
    setInstantFunds({ ...real, reserve: async (input) => {
      const reserved = await real.reserve(input);
      elapsed = 60_000;
      return reserved;
    } });
    app.calls = [];
    try {
      await askSong(grant.id, `late-hold-${tag}`);
    } finally {
      clock.mockRestore();
      wireInstantFunds();
    }
    expect(app.calls).toEqual([]);
    expect((await recordOf(`late-hold-${tag}`))?.state).toBe('released');
    expect(await money()).toEqual(before);
  });

  test('a normalized action cannot take the same offered name as a literal one on add, recheck or dispatch', async () => {
    asBoss();
    const grant = await grantOf();
    const names = ['a.b', offeredName('ours-demo', 'a.b').slice('demo_'.length)];
    const tools = names.map((name) => ({ name, inputSchema: { type: 'object' }, priceMicros: 0 }));
    const prices = Object.fromEntries(names.map((name) => [name, 0]));
    const respond = (id: string, result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { headers: { 'content-type': 'application/json' } });
    const offer = () => mockApp.mockResolvedValueOnce(respond('init', {})).mockResolvedValueOnce(new Response(null, { status: 202 })).mockResolvedValueOnce(respond('orbit-1', { tools }));
    offer();
    const body = { requestId: randomUUID(), name: `Duplicate ${tag}`, blurb: 'Example', serverUrl: ADDRESS, access: 'universe', key: SECRET, prices };
    expect((await addAdded(request('/api/admin/added-apps', { method: 'POST', body }))).status).toBe(422);
    offer();
    expect((await change({ recheck: true, prices })).status).toBe(422);
    const original = await prisma.appCatalogEntry.findUniqueOrThrow({ where: { id: appId } });
    app.calls = [];
    try {
      await prisma.appCatalogEntry.update({ where: { id: appId }, data: { actions: tools } });
      const name = offeredName(appKey, 'a.b', 1);
      const result = await send(grant.id, { method: 'tools/call', params: { name } }, `duplicate-${tag}`);
      expect(textOf(result)).toContain('no longer offers this');
      expect(app.calls).toEqual([]);
    } finally {
      await prisma.appCatalogEntry.update({ where: { id: appId }, data: { actions: original.actions! } });
    }
  });

  test('never charged more than the price that was shown', async () => {
    const grant = await grantOf();
    const listed = await send(grant.id, { jsonrpc: '2.0', id: 'l', method: 'tools/list' });
    const tools = (listed.message?.result.tools ?? []) as { name: string; _meta: { priceMicros: number } }[];
    expect(tools.map((tool) => tool._meta.priceMicros).sort()).toEqual([0, 400_000]);

    const before = await money();
    await setPrices({ make_song: 900_000 });
    app.calls = [];
    // The old price, and no price at all (an older bot server): nothing is sent, held or recorded
    for (const [callId, extra] of [[`old-${tag}`, { priceMicros: 400_000 }], [`none-${tag}`, {}]] as const) {
      const refused = await callSong(grant.id, callId, extra);
      expect(textOf(refused)).toContain('costs $0.90 a use now');
      expect(await recordOf(callId)).toBeNull();
    }
    expect(app.calls).toHaveLength(0);
    expect(await money()).toEqual(before);

    // A lower price runs at the lower one
    await setPrices({ make_song: 300_000 });
    expect(textOf(await callSong(grant.id, `cheaper-${tag}`))).toContain('Here is your song');
    expect(await money()).toEqual({ held: before.held, charged: before.charged + 300_000 });

    // A free action that became paid, sent as free
    await setPrices({ list_songs: 100_000 });
    app.calls = [];
    const free = await send(grant.id, { jsonrpc: '2.0', id: 'f', method: 'tools/call', params: { name: offeredName(appKey, 'list_songs'), arguments: {} } }, `became-paid-${tag}`, { priceMicros: 0 });
    expect(textOf(free)).toContain('costs $0.10 a use now');
    expect(app.calls).toHaveLength(0);
    await setPrices({ make_song: 400_000, list_songs: 0 });
  });

  test('a charge is on the receipt and in the books of uses, and counts for its task', async () => {
    const grant = await grantOf();
    const taskKey = `task-${tag}`;
    const rule = await proposeRule({ botId: brick, speakerId: sara, scope: 'person', period: 'task', capMicros: 500_000 });
    expect(rule.ok).toBe(true);
    // A receipt the task already ended with nothing taken is put right
    await openReceipt({ botId: brick, personId: sara, taskKey, title: 'Exa search', category: 'apps', payer: { kind: 'sponsor', name: 'Existing payer' } });
    await closeReceipt({ botId: brick, personId: sara, taskKey, state: 'refunded' });

    const before = await money();
    expect(textOf(await callSong(grant.id, `one-${tag}`, { priceMicros: 400_000, taskKey }))).toContain('Here is your song');
    app.calls = [];
    const second = await callSong(grant.id, `two-${tag}`, { priceMicros: 400_000, taskKey });
    expect(textOf(second)).toContain('$0.50');
    expect(app.calls).toHaveLength(0);
    expect(await money()).toEqual({ held: before.held, charged: before.charged + 400_000 });
    if (rule.ok) await endRule(rule.rule.id, sara);

    const use = (await recordOf(`one-${tag}`))!;
    expect(await prisma.meterEvent.findUnique({ where: { eventId: `added:${use.id}` } })).toMatchObject({ kind: 'app_use', route: 'added_app', payerKind: 'universe', costMicros: null, detail: { customerMicros: 400_000, taskKey } });
    const receipt = await prisma.taskReceipt.findUniqueOrThrow({ where: { botId_taskKey: { botId: brick, taskKey } } });
    expect(receipt).toMatchObject({ state: 'done', outcome: 'done', payerKind: 'sponsor', payerName: 'Existing payer' });
    const shown = (await activityFor(sara)).find((item) => item.title === 'Exa search');
    expect(shown?.lines).toContainEqual({ label: `${APP_NAME}, 1 use`, amountMicros: 400_000 });

    // With no task from the bot server, the use has a receipt of its own
    expect(textOf(await callSong(grant.id, `alone-${tag}`))).toContain('Here is your song');
    const alone = (await recordOf(`alone-${tag}`))!;
    const standalone = { botId_taskKey: { botId: brick, taskKey: alone.taskKey } };
    expect(await prisma.taskReceipt.findUniqueOrThrow({ where: standalone })).toMatchObject({ state: 'done', payerKind: 'person', payerPersonId: sara });
    expect((await activityFor(sara)).find((item) => item.title === 'Make a song')).toMatchObject({ state: 'done', lines: [{ label: `${APP_NAME}, 1 use`, amountMicros: 400_000 }] });
  });

  test('a hold that landed but was not answered is never left behind', async () => {
    const grant = await grantOf();
    // A small price from here on: most of the month's credit is spent by now
    await setPrices({ make_song: 50_000 });
    const before = await money();
    const real = createInstantFunds();
    setInstantFunds({ ...real, reserve: async (input) => (await real.reserve(input), { ok: false, reason: 'unavailable' }), release: async () => ({ ok: false }) });
    app.calls = [];
    await callSong(grant.id, `lost-hold-${tag}`, { priceMicros: 50_000 });
    wireInstantFunds();
    expect(app.calls).toHaveLength(0);
    expect((await recordOf(`lost-hold-${tag}`))?.state).toBe('holding');
    expect(await money()).toEqual({ held: before.held + 50_000, charged: before.charged });
    await sweepAddedUses(new Date(Date.now() + 60 * 60_000));
    expect((await recordOf(`lost-hold-${tag}`))?.state).toBe('released');
    expect((await money()).held).toBeLessThanOrEqual(before.held);
  });

  test('a charge that could not be written down still gives the answer, and the sweep finishes it', async () => {
    const grant = await grantOf();
    const before = await money();
    const real = createInstantFunds();
    setInstantFunds({ ...real, settle: async (input) => { await real.settle(input); throw new Error('the books went away'); } });
    expect(textOf(await callSong(grant.id, `no-note-${tag}`, { priceMicros: 50_000 }))).toContain('Here is your song');
    wireInstantFunds();
    expect((await recordOf(`no-note-${tag}`))?.state).toBe('worked');
    await sweepAddedUses();
    expect((await recordOf(`no-note-${tag}`))?.state).toBe('charged');
    expect((await money()).charged).toBe(before.charged + 50_000);
  });

  test('uses that cannot be finished never hold up the rest', async () => {
    const use = (callId: string) => prisma.addedAppUse.create({ data: { entryKey: appKey, personId: sara, botId: brick, callId, tool: 'make_song', priceMicros: 100_000, state: 'worked', taskKey: callId } });
    // No hold was ever made for the first, so the books never take it
    const stuck = await use(`stuck-${tag}`);
    const good = await use(`behind-${tag}`);
    const { getInstantFunds } = await import('@/lib/instant/funds');
    await getInstantFunds().reserve({ key: `added:${good.id}`, personId: sara, amountMicros: 100_000, botId: brick, charge: { class: 'instant', route: 'added_app', provider: appKey } });
    await prisma.$executeRawUnsafe(`UPDATE added_app_uses SET updated_at = (now() AT TIME ZONE 'utc') - interval '1 minute' WHERE id = '${stuck.id}'`);
    expect(await sweepAddedUses(new Date(), 1)).toEqual({ charged: 0, released: 0 });
    expect(await sweepAddedUses(new Date(), 1)).toEqual({ charged: 1, released: 0 });
    await prisma.addedAppUse.delete({ where: { id: stuck.id } });
  });

  test('paused or turned off, nothing new is charged, and a call that ran says so', async () => {
    const grant = await grantOf();
    const before = await money();
    app.calls = [];
    await pauseCapability('apps', boss);
    expect((await callSong(grant.id, `alone-${tag}`)).raw.code).toBe('already_asked');
    await resumeCapability('apps', boss);
    await pauseCapability('instant', boss);
    expect((await callSong(grant.id, `instant-paused-${tag}`)).raw.code).toBe('paused');
    await resumeCapability('instant', boss);

    await prisma.appCatalogEntry.update({ where: { id: appId }, data: { enabled: false } });
    expect((await callSong(grant.id, `off-${tag}`)).raw.reason).toBe('off');
    expect(await toolPrice({ kind: 'added', entryKey: appKey, tool: offeredName(appKey, 'make_song') })).toBeNull();
    await prisma.appCatalogEntry.update({ where: { id: appId }, data: { enabled: true } });
    expect(app.calls).toHaveLength(0);
    expect(await money()).toEqual(before);
  });

  test('the App list and the catalog check agree when the App is turned off', async () => {
    const grant = await prisma.botMcpServer.findFirstOrThrow({ where: { botId: brick, connection: { catalogKey: appKey } } });
    const read = () => readConnection(grant.connectionId!, sara);
    const check = async () => {
      mockUser.current = null;
      const answer = await checkGrant(request('/test', { method: 'POST', token: ADMIN }), params({ id: brick, serverId: grant.id }));
      return answer.json();
    };
    mockApp.mockClear();
    expect(await read()).toMatchObject({ switchedOff: false });
    expect(await check()).toMatchObject({ checkKind: 'catalog', success: true, toolCount: 2 });
    expect((await prisma.botMcpServer.findUniqueOrThrow({ where: { id: grant.id } })).lastTestResult).toMatchObject({ checkKind: 'catalog' });
    await prisma.appCatalogEntry.update({ where: { id: appId }, data: { enabled: false } });
    try {
      expect(await read()).toMatchObject({ switchedOff: true });
      expect((await listConnections(sara)).find((one) => one.id === grant.connectionId)).toMatchObject({ switchedOff: true });
      expect(await check()).toMatchObject({ checkKind: 'catalog', success: false, toolCount: 0 });
      expect(mockApp).not.toHaveBeenCalled();
    } finally {
      await prisma.appCatalogEntry.update({ where: { id: appId }, data: { enabled: true } });
    }
  });

  test('an App with each person’s own key is connected with it', async () => {
    asBoss();
    const added = await addAdded(request('/api/admin/added-apps', { method: 'POST', body: { requestId: randomUUID(), name: `My image maker ${tag}`, blurb: 'Posters', serverUrl: ADDRESS, access: 'own_key' } }));
    const own = (await added.json()).app;
    asSara();
    const none = await connect(request('/api/me/apps', { method: 'POST', body: { catalogKey: own.key } }));
    expect([none.status, await none.json()]).toEqual([409, { error: 'key_needed' }]);
    const wrong = await connect(request('/api/me/apps', { method: 'POST', body: { catalogKey: own.key, key: 'nope' } }));
    expect([wrong.status, (await wrong.json()).error]).toEqual([422, 'key_refused']);
    const right = await connect(request('/api/me/apps', { method: 'POST', body: { catalogKey: own.key, key: SECRET } }));
    expect(right.status).toBe(201);
    const connection = await prisma.appConnection.findUniqueOrThrow({ where: { id: (await right.json()).id } });
    expect(connection).toMatchObject({ source: 'listed', authType: 'bearer', serverUrl: ADDRESS });
    expect(connection.authConfig).not.toContain(SECRET);
    // Never given to a Brick on its own: it is their account
    expect((await served()).some((one) => one.name === `My image maker ${tag}`)).toBe(false);
  });

  test('a personal key uses the accepted header and a move during the check requires a new check', async () => {
    const key = `own-api-${tag}`;
    const entry = await prisma.appCatalogEntry.create({ data: { key, name: key, blurb: 'Pictures', serverUrl: ADDRESS, authType: 'bearer', access: 'own_key' } });
    const answer = mockApp.getMockImplementation()!;
    let move = true;
    mockApp.mockImplementation(async (url: string, init: { method: string; headers: Record<string, string> }) => {
      if (init.headers['X-API-Key'] !== SECRET) return new Response(null, { status: 401 });
      if (move) {
        move = false;
        await prisma.appCatalogEntry.update({ where: { id: entry.id }, data: { serverUrl: ADDRESS + '/new', updatedAt: new Date(entry.updatedAt.getTime() + 1000) } });
      }
      return answer(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${SECRET}` } });
    });
    asSara();
    try {
      const add = () => connect(request('/api/me/apps', { method: 'POST', body: { catalogKey: key, key: SECRET } }));
      const first = await add();
      expect([first.status, (await first.json()).error]).toEqual([409, 'key_needed']);
      expect(await prisma.appConnection.count({ where: { catalogKey: key } })).toBe(0);
      expect((await add()).status).toBe(201);
      const row = await prisma.appConnection.findFirstOrThrow({ where: { catalogKey: key } });
      expect(row).toMatchObject({ authType: 'api-key', serverUrl: ADDRESS + '/new', ownerId: sara });
      expect(decryptApiKey(row.authConfig!)).toBe(SECRET);
    } finally {
      mockApp.mockImplementation(answer);
    }
  });

  test('the address of an App on Universe’s key is never given out by looking for its website', async () => {
    const host = `private-${tag}.example`;
    const hidden = `https://api.${host}/k/9f2c`;
    const data = { key: `ours-hidden-${tag}`, name: `Hidden ${tag}`, blurb: 'Hidden', serverUrl: hidden, authType: 'bearer', access: 'universe' };
    await prisma.appCatalogEntry.create({ data });
    mockApp.mockImplementation(async (url: string) => (url === hidden ? new Response('', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } }) : new Response('', { status: 404 })));
    const found = await findMcpLink(host);
    expect(found).toEqual({ status: 'not_found', website: host });
    expect(mockApp.mock.calls.map(([url]) => url)).not.toContain(hidden);
    // One people reach with their own key is shown, as before
    await prisma.appCatalogEntry.update({ where: { key: data.key }, data: { access: 'own_key' } });
    expect(await findMcpLink(host)).toMatchObject({ status: 'found', serverUrl: hidden, foundBy: 'list' });
    await prisma.appCatalogEntry.delete({ where: { key: data.key } });
    appAnswers();
  });

  test('a key inside the address is refused for an App on Universe’s key', async () => {
    asBoss();
    const inside = `${ADDRESS}?apiKey=abc123`;
    const words = { error: 'Take the key out of the address and put it in Universe’s key.' };
    const checked = await checkAdded(request('/api/admin/added-apps/check', { method: 'POST', body: { serverUrl: inside, access: 'universe' } }));
    expect([checked.status, await checked.json()]).toEqual([422, words]);
    const added = await addAdded(request('/api/admin/added-apps', { method: 'POST', body: { requestId: randomUUID(), name: `Inside ${tag}`, blurb: 'Songs', serverUrl: inside, access: 'universe', prices: {} } }));
    expect([added.status, await added.json()]).toEqual([422, words]);
    const changed = await change({ serverUrl: `${ADDRESS}#access_token=abc`, key: SECRET });
    expect([changed.status, await changed.json()]).toEqual([422, words]);
  });

  test('super admins are told when an added App stops accepting the codes typed for it', async () => {
    const authConfig = encryptApiKey(JSON.stringify({ clientId: `client-${tag}`, clientSecret: 's', authorizeUrl: `https://${HOST}/a`, tokenUrl: `https://${HOST}/t`, byHand: true }));
    await prisma.appCatalogEntry.create({ data: { key: `ours-signs-${tag}`, name: `Signs ${tag}`, blurb: 'Signs in', serverUrl: ADDRESS, authType: 'oauth', authConfig, access: 'signin' } });
    // Only the same codes at the same token address count: a Client ID alone is public
    await tellCodesEnded({ clientId: `client-${tag}`, clientSecret: 'guess', tokenUrl: `https://${HOST}/t` });
    expect(await prisma.userNotice.count({ where: { userId: boss, kind: 'app-codes-ended' } })).toBe(0);
    await tellCodesEnded({ clientId: `client-${tag}`, clientSecret: 's', tokenUrl: `https://${HOST}/t` });
    const notice = await prisma.userNotice.findFirstOrThrow({ where: { userId: boss, kind: 'app-codes-ended' } });
    expect(notice.href).toBe('/admin/ai-providers/apps');
    await prisma.userNotice.deleteMany({ where: { userId: boss } });
    await prisma.appCatalogEntry.delete({ where: { key: `ours-signs-${tag}` } });
  });

  test('a sign-in to an added App that moved is made at its new address, and the old one works until then', async () => {
    const key = `ours-moves-${tag}`;
    const moved = `https://mcp2-${tag}.example/mcp`;
    const setup = (at: string) => ({ clientId: 'c', authorizeUrl: `${new URL(at).origin}/authorize`, tokenUrl: `${new URL(at).origin}/token` });
    const kept = async (id: string) => {
      const row = await prisma.appConnection.findUniqueOrThrow({ where: { id } });
      return { serverUrl: row.serverUrl, config: JSON.parse(decryptApiKey(row.authConfig!)) as Record<string, unknown> };
    };
    await prisma.appCatalogEntry.create({ data: { key, name: `Moves ${tag}`, blurb: 'Signs in', serverUrl: ADDRESS, authType: 'oauth', authConfig: encryptApiKey(JSON.stringify(setup(ADDRESS))), access: 'signin' } });
    asSara();
    const made = ((await (await connect(request('/api/me/apps', { method: 'POST', body: { catalogKey: key } }))).json()) as { id: string }).id;
    await prisma.appConnection.update({ where: { id: made }, data: { authConfig: encryptApiKey(JSON.stringify({ ...setup(ADDRESS), accessToken: 'old' })) } });
    await prisma.appCatalogEntry.update({ where: { key }, data: { serverUrl: moved, authConfig: encryptApiKey(JSON.stringify(setup(moved))) } });

    const before = { orbit: process.env.ADMIN_API_URL, fetch: global.fetch };
    process.env.ADMIN_API_URL = 'https://orbit.example.test';
    try {
      const started = (await (await startSignIn(request(`/api/me/apps/${made}/sign-in`), params({ connectionId: made }))).json()) as { authorizeUrl: string };
      const authorize = new URL(started.authorizeUrl);
      expect(authorize.searchParams.get('resource')).toBe(moved);
      expect(await kept(made)).toMatchObject({ serverUrl: ADDRESS, config: { accessToken: 'old', next: { serverUrl: moved } } });

      mockOutbound.allow = true;
      global.fetch = jest.fn(async () => new Response(JSON.stringify({ access_token: 'new', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
      await signInReturn(request(`/api/oauth/mcp-callback?code=abc&state=${encodeURIComponent(authorize.searchParams.get('state')!)}`));
      expect(await kept(made)).toMatchObject({ serverUrl: moved, config: { accessToken: 'new' } });
    } finally {
      mockOutbound.allow = false;
      global.fetch = before.fetch;
      restore('ADMIN_API_URL', before.orbit);
      await disconnect(sara, made);
      await prisma.appCatalogEntry.delete({ where: { key } });
    }
  });

  test('charged only once the bot server has the answer: a stopped task or a lost reply costs nothing', async () => {
    const grant = await grantOf();
    asBoss();
    await setPrices({ make_song: 10_000, list_songs: 0 });
    const state = async (callId: string) => (await prisma.addedAppUse.findFirstOrThrow({ where: { botId: brick, callId } })).state;
    const before = await money();

    // The App answered, and nobody says the answer arrived
    expect(textOf(await askSong(grant.id, `gone-${tag}`, { priceMicros: 10_000 }))).toContain('Here is your song');
    expect(await state(`gone-${tag}`)).toBe('answered');
    expect(await money()).toEqual({ held: before.held + 10_000, charged: before.charged });
    await sweepAddedUses();
    expect(await state(`gone-${tag}`)).toBe('answered');
    await sweepAddedUses(new Date(Date.now() + 60 * 60_000));
    expect(await state(`gone-${tag}`)).toBe('released');
    // A word that comes too late charges nothing
    await received(grant.id, `gone-${tag}`);
    expect(await state(`gone-${tag}`)).toBe('released');
    expect(await money()).toEqual(before);

    // It arrives, and is said twice: charged once
    await askSong(grant.id, `here-${tag}`, { priceMicros: 10_000 });
    await received(grant.id, `here-${tag}`);
    await received(grant.id, `here-${tag}`);
    expect(await state(`here-${tag}`)).toBe('charged');
    expect(await money()).toEqual({ held: before.held, charged: before.charged + 10_000 });
    // And a word about a call that never ran is nothing
    expect((await received(grant.id, `never-${tag}`)).status).toBe(200);
    expect(await money()).toEqual({ held: before.held, charged: before.charged + 10_000 });
  });

  test('a paid use is in the report under its App, and in the total', async () => {
    const report = await demandReport(30);
    const row = report.apps.find((one) => one.key === appKey)!;
    expect(row).toMatchObject({ name: APP_NAME, added: true, kind: 'instant', route: 'universe', costMicros: null, byRoute: { composio: { uses: 0 } } });
    expect(row.uses).toBeGreaterThan(0);
    expect(row.byRoute.universe.uses).toBe(row.uses);
    expect(report.totals.uses).toBeGreaterThanOrEqual(row.uses);
  });

  test('a change made from an older look at the App is refused, so a saved price cut stays', async () => {
    asBoss();
    await setPrices({ make_song: 900_000, list_songs: 0 });
    const opened = (await prisma.appCatalogEntry.findUniqueOrThrow({ where: { id: appId } })).updatedAt.toISOString();
    const patch = (body: Record<string, unknown>) => changeAdded(request(`/api/admin/added-apps/${appId}`, { method: 'PATCH', body }), params({ id: appId }));
    const price = async () => (await prisma.appCatalogEntry.findUniqueOrThrow({ where: { id: appId } })).actions as { name: string; priceMicros: number }[];

    // Another window cuts the price while this one asks the App again
    const answers = mockApp.getMockImplementation()!;
    let cut = false;
    mockApp.mockImplementation(async (url: string, init: { body?: string }) => {
      if (!cut && init.body?.includes('tools/list')) {
        cut = true;
        await setPrices({ make_song: 400_000, list_songs: 0 });
      }
      return answers(url, init);
    });
    const revision = (await prisma.botMcpServer.findFirstOrThrow({ where: { botId: brick, connection: { catalogKey: appKey } } })).policyRevision;
    const slow = await patch({ revision: opened, recheck: true, prices: { make_song: 900_000, list_songs: 0 } });
    mockApp.mockImplementation(answers);
    expect([cut, slow.status]).toEqual([true, 409]);
    expect((await price()).find((one) => one.name === 'make_song')!.priceMicros).toBe(400_000);
    expect((await prisma.botMcpServer.findFirstOrThrow({ where: { botId: brick, connection: { catalogKey: appKey } } })).policyRevision).toBe(revision);
    // The same from a form opened before the cut, with nothing slow about it
    expect((await patch({ revision: opened, blurb: 'Songs', prices: { make_song: 900_000, list_songs: 0 } })).status).toBe(409);
    expect((await price()).find((one) => one.name === 'make_song')!.priceMicros).toBe(400_000);
  });

  test('Add sent again, or twice at once, makes one App and one of it on each Brick', async () => {
    asBoss();
    const add = (body: Record<string, unknown>) => addAdded(request('/api/admin/added-apps', { method: 'POST', body }));
    const body = { requestId: randomUUID(), name: `Twice ${tag}`, blurb: 'Songs', serverUrl: ADDRESS, access: 'universe', key: SECRET, prices: { make_song: 10_000, list_songs: 0 } };
    const both = await Promise.all([add(body), add(body)]);
    const again = await add(body);
    expect([...both, again].map((response) => response.status)).toEqual([201, 201, 201]);
    const ids = await Promise.all([...both, again].map(async (response) => (await response.json()).app.id as string));
    expect(new Set(ids).size).toBe(1);
    expect(await prisma.appCatalogEntry.count({ where: { name: `Twice ${tag}` } })).toBe(1);
    await served();
    asBoss();
    expect(await prisma.botMcpServer.count({ where: { botId: brick, name: `Twice ${tag}` } })).toBe(1);
    // Something else typed before the second try is not taken for saved
    expect((await add({ ...body, prices: { make_song: 20_000, list_songs: 0 } })).status).toBe(409);
    expect((await add({ ...body, blurb: 'Posters' })).status).toBe(409);
    await removeAdded(request(`/api/admin/added-apps/${ids[0]}`, { method: 'DELETE' }), params({ id: ids[0] }));
  });

  test('new codes for a sign-in from the older list are saved, and codes for an App with no sign-in are refused', async () => {
    asBoss();
    const address = `https://legacy-${tag}.example/mcp`;
    const old = JSON.stringify({ clientId: 'old', authorizeUrl: `https://legacy-${tag}.example/authorize`, tokenUrl: `https://legacy-${tag}.example/token` });
    const legacy = await prisma.appCatalogEntry.create({ data: { key: `legacy-${tag}`, name: `Legacy ${tag}`, blurb: 'Signs in', serverUrl: address, authType: 'oauth', authConfig: encryptApiKey(old) } });
    expect((await change({ clientSecret: 'secret' }, legacy.id)).status).toBe(400);
    mockCleanup.fail = 'save';
    try {
      expect((await change({ clientId: 'new', clientSecret: 'secret' }, legacy.id)).status).toBe(500);
      expect((await prisma.appCatalogEntry.findUniqueOrThrow({ where: { id: legacy.id } })).authConfig).toBe(legacy.authConfig);
    } finally {
      mockCleanup.fail = '';
    }
    expect((await change({ clientId: 'new', clientSecret: 'secret' }, legacy.id)).status).toBe(200);
    const saved = await prisma.appCatalogEntry.findUniqueOrThrow({ where: { id: legacy.id } });
    expect(JSON.parse(decryptApiKey(saved.authConfig!))).toMatchObject({ clientId: 'new', clientSecret: 'secret' });
    expect(saved.access).toBe('signin');

    const open = await prisma.appCatalogEntry.create({ data: { key: `open-${tag}`, name: `Open ${tag}`, blurb: 'No sign-in', serverUrl: ADDRESS, authType: 'none' } });
    const name = 'A'.repeat(255);
    await prisma.appCatalogEntry.update({ where: { id: open.id }, data: { name } });
    expect((await change({ name, blurb: 'New description' }, open.id)).status).toBe(200);
    expect((await change({ name: name + 'a' }, open.id)).status).toBe(400);
    const check = (id: string) => checkAdded(request('/api/admin/added-apps/check', { method: 'POST', body: { id, access: 'none', serverUrl: ADDRESS } }));
    expect((await check(legacy.id)).status).toBe(422);
    const answers = mockApp.getMockImplementation()!;
    mockApp.mockImplementation((url: string, init: RequestInit) => {
      expect(new Headers(init.headers).has('Authorization')).toBe(false);
      return answers(url, { ...init, headers: { Authorization: `Bearer ${SECRET}` } });
    });
    try {
      const checked = await check(open.id);
      expect(checked.status).toBe(200);
      expect(await checked.json()).toMatchObject({ signIn: false, needsKey: false });
    } finally {
      mockApp.mockImplementation(answers);
    }
    const refused = await change({ clientId: 'new' }, open.id);
    expect(refused.status).toBe(422);
    expect((await prisma.appCatalogEntry.findUniqueOrThrow({ where: { id: open.id } })).authConfig).toBeNull();
    await prisma.appCatalogEntry.deleteMany({ where: { id: { in: [legacy.id, open.id] } } });
  });

  test('removal includes a connection completed while the catalog lock was waiting', async () => {
    const key = `waiting-${tag}`;
    const entry = await prisma.appCatalogEntry.create({ data: { key, name: key, blurb: key, serverUrl: ADDRESS, access: 'universe', authType: 'none' } });
    asBoss();
    const remove = () => removeAdded(request('/remove', { method: 'DELETE' }), params({ id: entry.id }));
    let removing!: ReturnType<typeof remove>;
    const id = await prisma.$transaction(async (tx) => {
      const [held] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid FROM app_catalog_entries WHERE id = ${entry.id} FOR SHARE`;
      removing = remove();
      const started = Date.now();
      while (!(await prisma.$queryRaw<unknown[]>`SELECT 1 FROM pg_stat_activity WHERE ${held.pid}::int = ANY(pg_blocking_pids(pid))`).length) {
        if (Date.now() - started > 3000) throw new Error('Removal never waited for the catalog');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const created = await createConnection(sara, { name: key, serverUrl: ADDRESS, source: 'universe', authType: 'none', catalogKey: key }, tx);
      return created.id;
    });
    expect((await removing).status).toBe(204);
    expect(await prisma.appConnection.findUnique({ where: { id } })).toBeNull();
  });

  test('a failed cleanup leaves the entry, connection and grant together for a retry', async () => {
    const grant = await prisma.botMcpServer.findFirstOrThrow({ where: { botId: brick, connection: { catalogKey: appKey } } });
    asBoss();
    mockCleanup.fail = 'remove';
    try {
      expect((await removeAdded(request('/remove', { method: 'DELETE' }), params({ id: appId }))).status).toBe(500);
    } finally {
      mockCleanup.fail = '';
    }
    expect(await prisma.appCatalogEntry.findUnique({ where: { id: appId } })).not.toBeNull();
    expect(await prisma.appConnection.findUnique({ where: { id: grant.connectionId! } })).toMatchObject({ catalogKey: appKey });
    expect(await prisma.botMcpServer.findUnique({ where: { id: grant.id } })).not.toBeNull();
  });

  test('removing a paid App takes it from everyone', async () => {
    const grant = await prisma.botMcpServer.findFirstOrThrow({ where: { botId: brick, connection: { catalogKey: appKey } } });
    asBoss();
    expect((await removeAdded(request(`/api/admin/added-apps/${appId}`, { method: 'DELETE' }), params({ id: appId }))).status).toBe(204);
    expect(await prisma.appConnection.count({ where: { ownerId: sara, source: 'universe' } })).toBe(0);
    expect(await prisma.botMcpServer.findUnique({ where: { id: grant.id } })).toBeNull();
    expect((await served()).some((one) => one.name === APP_NAME)).toBe(false);
  });
});

describe('Added App names and sessions', () => {
  test('long keys and their suffixes stay distinct while an existing action keeps its approved name', () => {
    const prefix = 'ours-' + 'x'.repeat(24);
    const keys = [prefix, prefix + 'a', prefix + 'b', prefix + 'a-2'];
    expect(new Set(keys.map((key) => offeredName(key, 'play'))).size).toBe(keys.length);
    const [legacy] = readActions([{ name: 'play', priceMicros: 1, inputSchema: {} }]);
    expect(offeredName(keys[1], legacy.name, legacy.nameVersion)).toBe(offeredName(prefix, 'play'));
    expect(offeredName(keys[1], 'play')).not.toBe(offeredName(prefix, 'play'));
  });

  test.each([40, 41, 60, 61])('a %i character App name uses the added-App receipt limit', (length) => {
    const name = 'A'.repeat(length);
    const lines = receiptLines([{ kind: 'app_use', route: 'added_app', quantity: 1, costMicros: null, detail: { app: name, customerMicros: 300 } }], 'Brick');
    expect(lines).toEqual([{ label: `${length > 60 ? 'Apps' : name}, 1 use`, amountMicros: 300 }]);
  });

  const answer = (id: string, result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { headers: { 'content-type': 'application/json', 'mcp-session-id': 'test' } });
  const server = { url: ADDRESS, authType: 'bearer' as const, key: '2' };
  beforeEach(() => mockApp.mockReset());
  afterEach(() => appAnswers());

  test('a numeric key is cleaned from text without breaking JSON numbers, error controls or version headers', async () => {
    mockApp.mockResolvedValueOnce(answer('init', { protocolVersion: '2025-06-18' }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(answer('orbit-1', { isError: true, content: [{ type: 'text', text: 'key: 2' }], structuredContent: { count: 123, nested: [{ two: '2' }] } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const result = await withAppServer(server, { timeoutMs: 1000 }, (session) => session.request('tools/call'));
    expect(result).toEqual({ isError: true, content: [{ type: 'text', text: 'key: [removed]' }], structuredContent: { count: 123, nested: [{ two: '[removed]' }] } });
    expect(mockApp.mock.calls[2][1].headers['MCP-Protocol-Version']).toBe('2025-06-18');
  });

  test.each(['init', 'notify'])('closes an allocated session on a failed %s', async (step) => {
    mockApp.mockResolvedValueOnce(answer('init', step === 'init' ? null : {}));
    if (step === 'notify') mockApp.mockRejectedValueOnce(new Error('notified failed'));
    mockApp.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const work = jest.fn();
    await expect(withAppServer(server, { timeoutMs: 1000 }, work)).rejects.toThrow();
    expect(work).not.toHaveBeenCalled();
    expect(mockApp).toHaveBeenLastCalledWith(ADDRESS, expect.objectContaining({ method: 'DELETE', headers: expect.objectContaining({ 'Mcp-Session-Id': 'test' }) }));
  });

  test('a stalled close is bounded by the remaining budget', async () => {
    mockApp.mockResolvedValueOnce(answer('init', {}))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockImplementationOnce(() => new Promise(() => undefined));
    const started = Date.now();
    await expect(withAppServer(server, { timeoutMs: 1000, deadline: started + 150 }, async () => 42)).resolves.toBe(42);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(mockApp.mock.calls[2][1].signal.aborted).toBe(true);
  });
});

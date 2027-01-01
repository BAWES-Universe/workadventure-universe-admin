/**
 * An App of the directory with its own sign-in (the super admin's Apps page), against a real database, a FAKE adapter and a faked app at
 * the address. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database. Nothing outside is ever called.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const mockUser: { current: { id: string; email?: string | null; isGuest?: boolean } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: (email: string | null) => email === 'boss@example.test', superAdminEmails: () => ['boss@example.test'] }));
const mockApp = jest.fn();
const mockClearOld = { fail: false };
jest.mock('@/lib/app-codes-ended', () => {
  const real = jest.requireActual<typeof import('@/lib/app-codes-ended')>('@/lib/app-codes-ended');
  return {
    ...real,
    forgetCodesEndedBefore: async (...args: Parameters<typeof real.forgetCodesEndedBefore>) => {
      await real.forgetCodesEndedBefore(...args);
      if (mockClearOld.fail) throw new Error('Save interrupted');
    },
  };
});
// The faked app's names do not resolve: a test that returns from its sign-in page says its token address may be asked
const mockOutbound = { allow: false };
jest.mock('@/lib/mcp/outbound-guard', () => {
  const real = jest.requireActual('@/lib/mcp/outbound-guard');
  return { ...real, pinnedFetch: (...args: unknown[]) => mockApp(...args), checkOutboundUrl: (...args: unknown[]) => (mockOutbound.allow ? Promise.resolve({ allowed: true }) : real.checkOutboundUrl(...args)) };
});

// Set by a test to do something between a notice being decided on and being written
const mockBeforeNotice: { run: (() => Promise<unknown>) | null } = { run: null };
jest.mock('@/lib/notices', () => {
  const real = jest.requireActual('@/lib/notices');
  return { ...real, addNotice: async (input: unknown) => { await mockBeforeNotice.run?.(); return real.addNotice(input); } };
});

import { prisma } from '@/lib/db';
import { setAdapterForTests, type ReadyMadeAdapter } from '@/lib/app-adapter';
import { forgetOverrides } from '@/lib/app-adapter/settings';
import { directoryPage, topApps } from '@/lib/provider-apps/directory';
import { detailTimesForTests } from '@/lib/provider-apps/detail';
import { forgetProviderRows } from '@/lib/provider-apps/resolve';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { GET as readSignIn, PUT as saveSignIn, POST as checkAddress } from '@/app/api/admin/apps-sign-in/[key]/route';
import { GET as findApps } from '@/app/api/admin/apps-find/route';
import { POST as connectReadyMadeApp } from '@/app/api/me/apps/ready-made/route';
import { POST as addApp } from '@/app/api/me/apps/route';
import { GET as appPage } from '@/app/api/me/apps/directory/[key]/route';
import { GET as catalog } from '@/app/api/me/apps/catalog/route';
import { offerableForBrick } from '@/lib/app-offerable';
import { availableAsks, demandReport, recordAppAsk } from '@/lib/app-demand';
import { forgetCodesEndedBefore, tellCodesEnded } from '@/lib/app-codes-ended';
import { sealRegisterHelp } from '@/lib/app-register-help';
import { readConnectPage } from '@/lib/app-connect-page';
import { readOwnSignIn } from '@/lib/app-own-sign-in';
import { ownSignIns } from '@/lib/app-own-sign-in-read';
import { POST as registerHelp } from '@/app/api/me/apps/register-help/route';
import { checkAppUse, createConnection, grantToBrick, listConnections } from '@/lib/app-connections';
import { changeReadyMadeApps } from '@/lib/app-adapter/settings';
import { pauseCapability, resumeCapability } from '@/lib/capability-pause';
import { listReadyMadeForPerson } from '@/lib/app-adapter/ready-made';
import { GET as startSignIn } from '@/app/api/me/apps/[connectionId]/sign-in/route';
import { GET as startBrickSignIn } from '@/app/api/bots/[id]/mcp-servers/[serverId]/oauth/start/route';
import { createBrick } from '@/lib/brick-create';
import { addCatalogEntry, catalogEntrySchema, changeCatalogEntry, listCatalogForAdmin, removeCatalogEntry } from '@/lib/app-catalog';
import { beginConnectionSignIn } from '@/lib/app-connections';
import { GET as signInReturn } from '@/app/api/oauth/mcp-callback/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const KEY = `attio_${tag}`;
const ADDRESS = `https://mcp.${tag}.example/mcp`;
const ORIGIN = 'https://play.example.test';
const RETURN = `${ORIGIN}/oauth-popup-callback.html?oauth=success`;

const request = (path: string, init: { method?: string; body?: unknown } = {}) =>
  new NextRequest(`http://localhost${path}`, { method: init.method ?? 'GET', headers: { 'content-type': 'application/json' }, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });

let sara = '';
let boss = '';
let brick = '';
const envBefore = { key: process.env.ENCRYPTION_KEY, admin: process.env.ADMIN_API_URL, cors: process.env.CORS_ALLOWED_ORIGINS };
const restore = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** The app at the address: a 401 that points at its sign-in, and a registration that hands out a client. */
function appAnswers(options: { register?: boolean; base?: string; methods?: string[] | null } = {}) {
  const base = options.base ?? `https://auth.${tag}.example`;
  mockApp.mockImplementation(async (url: string) => {
    if (url.endsWith('/mcp') || url === `https://api.${tag}.example/`) return new Response('', { status: 401, headers: { 'WWW-Authenticate': `Bearer resource_metadata="${base}/resource"` } });
    if (url === `${base}/resource`) return json({ authorization_servers: [base] });
    if (url === `${base}/.well-known/oauth-authorization-server`) {
      return json({ authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, ...(options.register === false ? {} : { registration_endpoint: `${base}/register` }), scopes_supported: ['read', 'offline_access'], ...(options.methods === null ? {} : { token_endpoint_auth_methods_supported: options.methods ?? ['none', 'client_secret_basic'] }) });
    }
    if (url === `${base}/register`) return json({ client_id: 'registered-client' }, 201);
    return json({}, 404);
  });
}

const adapter = () =>
  ({
    startConnect: jest.fn(async () => ({ redirectUrl: 'https://connect.example/sign-in', providerAccountId: `ca_${tag}`, expiresAt: null })),
    connectionStatus: jest.fn(async (): Promise<'active' | 'pending' | 'failed'> => 'pending'),
    appLink: jest.fn(async () => ({ url: `https://ready.example/${tag}/mcp` })),
    callLink: jest.fn(),
    use: jest.fn(),
  }) as unknown as ReadyMadeAdapter & { startConnect: jest.Mock };

run('an App with its own sign-in, in a real database', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
    process.env.ADMIN_API_URL = 'https://orbit.example.test';
    process.env.CORS_ALLOWED_ORIGINS = ORIGIN;
    const person = (name: string, email?: string) => prisma.user.create({ data: { uuid: `${name}-${tag}`, email: email ?? `${name}-${tag}@example.test`, name } });
    sara = (await person('sara')).id;
    boss = (await person('boss', 'boss@example.test')).id;
    brick = (await createBrick({ ownerId: sara, name: 'Brick' })).id;
  });
  beforeEach(async () => {
    mockApp.mockReset();
    appAnswers();
    // Ready-made Apps are on for every test, whatever the machine running it has in its environment
    setAdapterForTests(adapter());
    await prisma.providerApp.create({ data: { key: KEY, name: `Attio ${tag}`, nameKey: `attio ${tag}`, slugKey: `attio${tag}`, blurb: 'Sales records', connect: 'key', authSchemes: ['API_KEY'], groups: ['other'], providerOrder: 1 } });
    forgetProviderRows();
  });
  const fetchBefore = global.fetch;
  afterEach(async () => {
    global.fetch = fetchBefore;
    mockOutbound.allow = false;
    setAdapterForTests(undefined);
    mockUser.current = null;
    forgetOverrides();
    forgetProviderRows();
    await prisma.appConnection.deleteMany({ where: { ownerId: sara } });
    await prisma.appCatalogEntry.deleteMany({ where: { key: KEY } });
    await prisma.providerApp.deleteMany({ where: { key: KEY } });
  });
  afterAll(async () => {
    restore('ENCRYPTION_KEY', envBefore.key);
    restore('ADMIN_API_URL', envBefore.admin);
    restore('CORS_ALLOWED_ORIGINS', envBefore.cors);
    await prisma.user.deleteMany({ where: { id: { in: [sara, boss] } } });
    await prisma.$disconnect();
  });

  const asSara = () => (mockUser.current = { id: sara, email: `sara-${tag}@example.test` });
  const asBoss = () => (mockUser.current = { id: boss, email: 'boss@example.test' });
  const save = async (body: Record<string, unknown>) => {
    asBoss();
    const response = await saveSignIn(request(`/api/admin/apps-sign-in/${KEY}`, { method: 'PUT', body }), params({ key: KEY }));
    return { status: response.status, body: await response.json() };
  };
  const turnOn = () => save({ on: true, serverUrl: ADDRESS });
  const connect = async () => {
    asSara();
    const response = await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: KEY, returnUrl: RETURN } }));
    return { status: response.status, body: (await response.json()) as { id?: string; redirectUrl?: string; error?: string } };
  };
  const page = async () => {
    asSara();
    return (await (await appPage(request(`/api/me/apps/directory/${KEY}`), params({ key: KEY }))).json()) as { connect: string; connectionId: string | null; ownSignIn?: { host: string; secure: boolean }; keyFields: unknown };
  };
  const entry = () => prisma.appCatalogEntry.findUnique({ where: { key: KEY } });
  const signedIn = (connectionId: string) => prisma.appConnection.update({ where: { id: connectionId }, data: { authConfig: encryptApiKey(JSON.stringify({ clientId: 'registered-client', authorizeUrl: 'https://a.example/a', tokenUrl: 'https://a.example/t', accessToken: 'token' })) } });

  it('is only for super admins', async () => {
    asSara();
    expect((await readSignIn(request(`/api/admin/apps-sign-in/${KEY}`), params({ key: KEY }))).status).toBe(403);
    expect((await saveSignIn(request(`/api/admin/apps-sign-in/${KEY}`, { method: 'PUT', body: { on: true, serverUrl: ADDRESS } }), params({ key: KEY }))).status).toBe(403);
    expect((await findApps(request(`/api/admin/apps-find?q=attio`))).status).toBe(403);
    expect(mockApp).not.toHaveBeenCalled();
    expect(await entry()).toBeNull();
  });

  it('gives the App’s page how many have it, what the ready-made way does, and what to hand an App that wants registering', async () => {
    setAdapterForTests(adapter());
    await prisma.appAction.create({ data: { toolkit: KEY, slug: `create_${tag}`, title: 'Create', heading: 'makesNew', source: 'name', position: 0 } });
    await turnOn();
    const id = (await connect()).body.id!;
    await signedIn(id);
    asBoss();
    const view = await (await readSignIn(request(`/api/admin/apps-sign-in/${KEY}`), params({ key: KEY }))).json();
    expect(view).toEqual(expect.objectContaining({ on: true, address: ADDRESS, connected: 1, uses: 0, actions: 'changes', brick: null }));
    expect(view.register).toEqual({ name: 'Universe', logo: 'https://orbit.example.test/assets/icon-512x512.png', returnAddress: expect.stringMatching(/^https:\/\//) });
    expect(JSON.stringify(view)).not.toContain('registered-client');
    await prisma.appAction.deleteMany({ where: { toolkit: KEY } });
  });

  it('checks a link without registering or saving anything', async () => {
    const check = async (address: string) => {
      asBoss();
      const response = await checkAddress(request(`/api/admin/apps-sign-in/${KEY}`, { method: 'POST', body: { address } }), params({ key: KEY }));
      return response.json();
    };
    const goes = { tokenHost: `auth.${tag}.example`, tokenElsewhere: false };
    expect(await check(ADDRESS)).toEqual({ status: 'works', serverUrl: ADDRESS, ...goes, checkedAt: expect.any(String) });
    // A page of their website, path and all, is looked up for the link like the website itself
    expect(await check(`https://www.${tag}.example/pricing`)).toEqual({ status: 'works', serverUrl: ADDRESS, ...goes, checkedAt: expect.any(String) });
    expect(mockApp.mock.calls.map(([url]) => url).filter((url: string) => url.endsWith('/register'))).toEqual([]);
    appAnswers({ register: false });
    const register = await check(ADDRESS);
    expect(register).toEqual({ status: 'register', serverUrl: ADDRESS, ...goes, developerUrl: null, help: expect.stringMatching(/^[A-Za-z0-9_-]+$/), checkedAt: expect.any(String) });
    // The words for their Brick are Orbit's own, for a super admin with a token Orbit made
    const ask = async (token: string) => {
      const response = await registerHelp(request('/api/me/apps/register-help', { method: 'POST', body: { token } }));
      return { status: response.status, body: await response.json() };
    };
    const said = await ask(register.help);
    expect(said.status).toBe(200);
    expect(said.body.words).toContain(`Help me register Universe with Attio ${tag}`);
    expect(said.body.words).toContain('Stop before Create');
    expect(said.body.words).toContain(`/admin/ai-providers/apps/${KEY}`);
    expect((await ask('made-up')).status).toBe(404);
    expect((await ask(sealRegisterHelp(KEY, null, Date.now() - 8 * 86_400_000))).status).toBe(404);
    asSara();
    expect((await ask(register.help)).status).toBe(403);
    mockApp.mockImplementation(async () => new Response('', { status: 404 }));
    expect(await check(ADDRESS)).toEqual({ status: 'none', reason: 'no_sign_in' });
    expect(await check('https://10.0.0.1/mcp')).toEqual({ status: 'none', reason: 'not_public' });
    expect(await entry()).toBeNull();

    // An address that cannot be asked just now is not said to have no sign-in
    asBoss();
    mockApp.mockImplementation(async () => Promise.reject(new Error('offline')));
    const unasked = await checkAddress(request(`/api/admin/apps-sign-in/${KEY}`, { method: 'POST', body: { address: ADDRESS } }), params({ key: KEY }));
    expect(unasked.status).toBe(503);
    expect(await turnOn()).toEqual({ status: 422, body: { reason: 'unchecked', message: 'Could not check the link. Try again.' } });
    expect(await entry()).toBeNull();

    asSara();
    expect((await checkAddress(request(`/api/admin/apps-sign-in/${KEY}`, { method: 'POST', body: { address: ADDRESS } }), params({ key: KEY }))).status).toBe(403);
  });

  it('lets a super admin find a disabled and unused App without putting it back in public searches', async () => {
    const query = `attio ${tag}`;
    try {
      await changeReadyMadeApps({ apps: { [KEY]: { enabled: false } } }, boss);
      forgetOverrides();
      forgetProviderRows();
      expect((await demandReport(30)).apps.map((app) => app.key)).not.toContain(KEY);
      asBoss();
      const response = await findApps(request(`/api/admin/apps-find?q=${encodeURIComponent(query)}`));
      expect((await response.json()).apps).toContainEqual(expect.objectContaining({ key: KEY, uses: 0 }));
      expect((await topApps(query, 10, { withSetup: true })).map((app) => app.key)).not.toContain(KEY);
      expect((await directoryPage({ ownerId: sara, q: query })).apps.map((app) => app.key)).not.toContain(KEY);
    } finally {
      await changeReadyMadeApps({ apps: { [KEY]: null } }, boss);
      forgetOverrides();
      forgetProviderRows();
    }
  });

  it('finds an App nobody has used, and keeps it on the page once it signs in on its own', async () => {
    setAdapterForTests(adapter());
    asBoss();
    const found = await (await findApps(request(`/api/admin/apps-find?q=attio%20${tag}`))).json();
    expect(found.apps).toEqual([expect.objectContaining({ key: KEY, uses: 0, people: 0, route: 'composio' })]);
    expect((await demandReport(30)).apps.map((app) => app.key)).not.toContain(KEY);
    await turnOn();
    expect((await demandReport(30)).apps.map((app) => app.key)).toContain(KEY);
  });

  it('checks the address, registers once, and never answers with the client', async () => {
    const saved = await turnOn();
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual(expect.objectContaining({ available: true, name: `Attio ${tag}`, on: true, address: ADDRESS, hasClient: true }));
    expect(JSON.stringify(saved.body)).not.toContain('registered-client');
    const made = await entry();
    expect(made).toMatchObject({ ownSignIn: true, ownSignInOn: true, enabled: false, authType: 'oauth', serverUrl: ADDRESS });
    expect(JSON.parse(decryptApiKey(made!.authConfig!))).toMatchObject({ clientId: 'registered-client', tokenUrl: `https://auth.${tag}.example/token` });

    // Off and on again with the same address: the address is looked at, nothing is registered, and the client is the one kept
    mockApp.mockClear();
    expect((await save({ on: false })).body.on).toBe(false);
    expect((await turnOn()).body.on).toBe(true);
    expect(mockApp.mock.calls.map(([url]) => url).filter((url: string) => url.endsWith('/register'))).toEqual([]);
    expect((await entry())!.authConfig).toBe(made!.authConfig);
  });

  it('asks before saving an address that is not secure', async () => {
    const insecure = `http://mcp.${tag}.example/mcp`;
    expect(await save({ on: true, serverUrl: insecure })).toEqual({ status: 409, body: { code: 'insecure' } });
    expect(await entry()).toBeNull();
    expect((await save({ on: true, serverUrl: insecure, acceptInsecure: true })).status).toBe(200);
    setAdapterForTests(adapter());
    expect((await page()).ownSignIn).toEqual({ host: `mcp.${tag}.example`, secure: false });
  });

  it('saves nothing when the token host is not the one that was shown', async () => {
    appAnswers({ register: false });
    const refused = await save({ on: true, serverUrl: ADDRESS, clientId: 'mine', clientSecret: 'very-secret', tokenHost: 'auth.shown-before.example' });
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe('changed');
    expect(await entry()).toBeNull();
    expect((await save({ on: true, serverUrl: ADDRESS, clientId: 'mine', clientSecret: 'very-secret', tokenHost: `auth.${tag}.example` })).status).toBe(200);
  });

  it('checks a saved link with no path as the link it is, so its new codes can be saved', async () => {
    appAnswers({ register: false });
    const root = `https://api.${tag}.example/`;
    expect((await save({ on: true, serverUrl: root, clientId: 'mine', clientSecret: 'very-secret' })).status).toBe(200);
    asBoss();
    const checked = await (await checkAddress(request(`/api/admin/apps-sign-in/${KEY}`, { method: 'POST', body: { address: root } }), params({ key: KEY }))).json();
    expect(checked).toMatchObject({ status: 'works', serverUrl: root, tokenHost: `auth.${tag}.example` });
  });

  it('asks to register first when the app registers nobody, and takes the Client ID brought back', async () => {
    appAnswers({ register: false });
    const refused = await turnOn();
    expect(refused).toEqual({ status: 422, body: { code: 'register', developerUrl: null, help: expect.stringMatching(/^[A-Za-z0-9_-]+$/), message: `Attio ${tag} wants Universe to register first.` } });
    expect(await entry()).toBeNull();
    const saved = await save({ on: true, serverUrl: ADDRESS, clientId: 'mine', clientSecret: 'very-secret' });
    expect(saved.status).toBe(200);
    expect(JSON.stringify(saved.body)).not.toContain('very-secret');
    expect(JSON.parse(decryptApiKey((await entry())!.authConfig!))).toMatchObject({ clientId: 'mine', clientSecret: 'very-secret' });
  });

  it('tells the super admins once when the App stops accepting codes typed in, and asks for new ones on its page', async () => {
    appAnswers({ register: false });
    await save({ on: true, serverUrl: ADDRESS, clientId: `mine-${tag}`, clientSecret: 'very-secret' });
    const told = () => prisma.userNotice.findMany({ where: { userId: boss, kind: 'app-codes-ended' } });
    const read = async () => {
      asBoss();
      return (await readSignIn(request(`/api/admin/apps-sign-in/${KEY}`), params({ key: KEY }))).json();
    };
    const mine = { clientId: `mine-${tag}`, clientSecret: 'very-secret', tokenUrl: `https://auth.${tag}.example/token` };
    // Another ID, secret or token address is not this App
    for (const other of [{ ...mine, clientId: 'some-other-client' }, { ...mine, clientSecret: 'a-guess' }, { ...mine, tokenUrl: 'https://elsewhere.test/token' }]) {
      await tellCodesEnded(other);
    }
    expect(await told()).toEqual([]);
    expect((await read()).codesEnded).toBeNull();

    await tellCodesEnded(mine);
    await tellCodesEnded(mine);
    expect(await told()).toEqual([expect.objectContaining({ title: `Attio ${tag} stopped accepting Universe’s codes`, href: `/admin/ai-providers/apps/${KEY}` })]);
    expect((await read()).codesEnded).toEqual({ developerUrl: null, help: expect.any(String) });
    // Off: the codes are still kept, and the page still says they are its own; nothing is asked of anyone while it is off
    await save({ on: false });
    expect(await readConnectPage(KEY)).toMatchObject({ on: false, typedIn: true, codesEnded: null });

    // New codes: what was said about the old ones is over
    await save({ on: true, serverUrl: ADDRESS, clientId: `new-${tag}`, clientSecret: 'another' });
    expect(await told()).toEqual([]);
    expect((await read()).codesEnded).toBeNull();
  });

  it('keeps the old codes and their notice together when saving is interrupted', async () => {
    appAnswers({ register: false });
    const clientId = `original-${tag}`;
    const clientSecret = 'example';
    await save({ on: true, serverUrl: ADDRESS, clientId, clientSecret });
    await tellCodesEnded({ clientId, clientSecret, tokenUrl: `https://auth.${tag}.example/token` });
    const before = (await entry())!.authConfig;
    mockClearOld.fail = true;
    try {
      expect((await save({ on: true, serverUrl: ADDRESS, clientId: `other-${tag}`, clientSecret })).status).toBe(500);
      expect((await entry())!.authConfig).toBe(before);
      expect(await prisma.userNotice.count({ where: { userId: boss, kind: 'app-codes-ended' } })).toBe(1);
    } finally {
      mockClearOld.fail = false;
      await prisma.userNotice.deleteMany({ where: { userId: boss, kind: 'app-codes-ended' } });
    }
  });

  it('leaves nothing said about codes that were replaced while it was being said', async () => {
    appAnswers({ register: false });
    await save({ on: true, serverUrl: ADDRESS, clientId: `mine-${tag}`, clientSecret: 'very-secret' });
    let replaced = false;
    mockBeforeNotice.run = async () => {
      replaced = true;
      await save({ on: true, serverUrl: ADDRESS, clientId: `new-${tag}`, clientSecret: 'another' });
    };
    try {
      await tellCodesEnded({ clientId: `mine-${tag}`, clientSecret: 'very-secret', tokenUrl: `https://auth.${tag}.example/token` });
    } finally {
      mockBeforeNotice.run = null;
    }
    expect(replaced).toBe(true);
    expect(await prisma.userNotice.count({ where: { userId: boss, kind: 'app-codes-ended' } })).toBe(0);
  });

  it('keeps what was said about the new codes when the old ones’ notice is cleared late', async () => {
    appAnswers({ register: false });
    await save({ on: true, serverUrl: ADDRESS, clientId: `mine-${tag}`, clientSecret: 'very-secret' });
    const tokenUrl = `https://auth.${tag}.example/token`;
    const newer = { clientId: `new-${tag}`, clientSecret: 'another', tokenUrl };
    mockBeforeNotice.run = async () => {
      mockBeforeNotice.run = null;
      // Replaced, and the new ones refused too, all before the old ones’ notice is written
      await save({ on: true, serverUrl: ADDRESS, clientId: newer.clientId, clientSecret: newer.clientSecret });
      await tellCodesEnded(newer);
    };
    try {
      await tellCodesEnded({ clientId: `mine-${tag}`, clientSecret: 'very-secret', tokenUrl });
    } finally {
      mockBeforeNotice.run = null;
    }
    expect(await prisma.userNotice.count({ where: { userId: boss, kind: 'app-codes-ended' } })).toBe(1);
    asBoss();
    expect((await (await readSignIn(request(`/api/admin/apps-sign-in/${KEY}`), params({ key: KEY }))).json()).codesEnded).not.toBeNull();
    // The clearing that comes after a save leaves what was already said about the codes just saved
    const told = () => prisma.userNotice.count({ where: { userId: boss, kind: 'app-codes-ended' } });
    await forgetCodesEndedBefore(KEY, newer);
    expect(await told()).toBe(1);
    await forgetCodesEndedBefore(KEY, { ...newer, clientId: 'newer-still' });
    expect(await told()).toBe(0);
  });

  it('says nothing about codes Orbit registered itself', async () => {
    await turnOn();
    await tellCodesEnded({ clientId: 'registered-client', tokenUrl: `https://auth.${tag}.example/token` });
    expect(await prisma.userNotice.count({ where: { userId: boss, kind: 'app-codes-ended' } })).toBe(0);
  });

  it('refuses a private address and an address with no sign-in, and saves nothing', async () => {
    expect((await save({ on: true, serverUrl: 'https://127.0.0.1/mcp' })).status).toBe(422);
    expect(mockApp).not.toHaveBeenCalled();
    mockApp.mockImplementation(async () => json({}, 404));
    expect((await turnOn()).status).toBe(422);
    expect(await entry()).toBeNull();
  });

  it('is one tap on the App’s page, sends the person to its own sign-in, and is never listed twice', async () => {
    const ready = adapter();
    setAdapterForTests(ready);
    await turnOn();
    const before = await page();
    expect(before).toMatchObject({ connect: 'signIn', connectionId: null, keyFields: null, ownSignIn: { host: `mcp.${tag}.example`, secure: true } });

    const made = await connect();
    expect(made.status).toBe(201);
    const url = new URL(made.body.redirectUrl!);
    expect(url.origin + url.pathname).toBe(`https://auth.${tag}.example/authorize`);
    expect(url.searchParams.get('client_id')).toBe('registered-client');
    expect(url.searchParams.get('resource')).toBe(ADDRESS);
    const state = JSON.parse(decryptApiKey(url.searchParams.get('state')!));
    expect(state).toMatchObject({ connectionId: made.body.id, personId: sara, redirectUrl: RETURN });
    expect(ready.startConnect).not.toHaveBeenCalled();
    const connection = await prisma.appConnection.findUniqueOrThrow({ where: { id: made.body.id! } });
    expect(connection).toMatchObject({ source: 'listed', catalogKey: KEY, providerToolkit: null, serverUrl: ADDRESS });

    // Tapped again before signing in: the same connection
    expect((await connect()).body.id).toBe(made.body.id);
    await signedIn(made.body.id!);
    expect(await connect()).toEqual({ status: 200, body: { id: made.body.id } });
    expect((await page()).connectionId).toBe(made.body.id);

    asSara();
    expect((await (await catalog(request('/api/me/apps/catalog'))).json()).apps.map((app: { key: string }) => app.key)).not.toContain(KEY);
    const offers = (await offerableForBrick(brick, `sara-${tag}`, `attio ${tag}`))!.filter((app) => app.key === KEY);
    expect(offers).toEqual([expect.objectContaining({ kind: 'readyMade', connectionId: made.body.id, connected: true })]);
  });

  it('leaves a person who already connected the App on the connection they have', async () => {
    const connectWithKey = jest.fn();
    setAdapterForTests({ ...adapter(), connectWithKey } as unknown as ReadyMadeAdapter);
    const old = await createConnection(sara, { name: 'Attio', serverUrl: 'https://ready.example/mcp', authType: 'none', authConfig: undefined, source: 'ready_made', providerToolkit: KEY, providerAccountId: `ca_${tag}`, connectKind: 'key' });
    await prisma.appConnection.update({ where: { id: old.id }, data: { providerConfirmedAt: new Date() } });
    await turnOn();
    expect((await page()).connectionId).toBe(old.id);
    const before = await prisma.appConnection.findUniqueOrThrow({ where: { id: old.id } });
    expect(await connect()).toEqual({ status: 200, body: expect.objectContaining({ id: old.id }) });
    expect(connectWithKey).not.toHaveBeenCalled();
    expect(await prisma.appConnection.findUniqueOrThrow({ where: { id: old.id } })).toEqual(before);
    expect(await prisma.appConnection.count({ where: { ownerId: sara, catalogKey: KEY } })).toBe(0);
  });

  it('takes a person whose ready-made sign-in never finished to the App’s own', async () => {
    setAdapterForTests(adapter());
    const unfinished = await createConnection(sara, { name: 'Attio', serverUrl: 'https://ready.example/mcp', authType: 'none', authConfig: undefined, source: 'ready_made', providerToolkit: KEY, providerAccountId: `ca_${tag}`, connectKind: 'signIn' });
    await turnOn();
    expect((await page()).connectionId).toBeNull();
    const made = await connect();
    expect(made.body.id).not.toBe(unfinished.id);
    expect(made.body.redirectUrl).toContain(`https://auth.${tag}.example/authorize`);
  });

  it('turned off again, keeps the connection a person made and goes back to the ready-made way for others', async () => {
    setAdapterForTests(adapter());
    await turnOn();
    const made = await connect();
    await signedIn(made.body.id!);
    await save({ on: false });
    const after = await page();
    expect(after).toMatchObject({ connect: 'key', connectionId: made.body.id });
    expect(after.ownSignIn).toBeUndefined();
    expect(await prisma.appConnection.findUnique({ where: { id: made.body.id! } })).toMatchObject({ catalogKey: KEY });
  });

  it('keeps a connection whose sign-in ran out as theirs when the App is turned off', async () => {
    setAdapterForTests(adapter());
    await turnOn();
    const made = (await connect()).body.id!;
    await prisma.appConnection.update({ where: { id: made }, data: { authConfig: encryptApiKey(JSON.stringify({ clientId: 'registered-client', authorizeUrl: 'https://a.example/a', tokenUrl: 'https://a.example/t', reconnectRequired: { at: new Date().toISOString(), reason: 'ended' } })) } });
    await save({ on: false });
    expect(await page()).toMatchObject({ connectionId: made });
  });

  it('still counts that connection as theirs after a new address replaced its setup and the new sign-in was not finished', async () => {
    setAdapterForTests(adapter());
    await turnOn();
    const made = (await connect()).body.id!;
    await prisma.appConnection.update({ where: { id: made }, data: { authConfig: encryptApiKey(JSON.stringify({ clientId: 'registered-client', authorizeUrl: 'https://a.example/a', tokenUrl: 'https://a.example/t', reconnectRequired: { at: new Date().toISOString(), reason: 'ended' } })) } });
    await save({ on: true, serverUrl: `https://mcp2.${tag}.example/mcp` });
    // Their try at signing in again, left half way
    await connect();
    const replaced = JSON.parse(decryptApiKey((await prisma.appConnection.findUnique({ where: { id: made } }))!.authConfig!)) as Record<string, unknown>;
    expect(replaced).toMatchObject({ signedInBefore: true });
    expect(replaced).not.toHaveProperty('reconnectRequired');
    expect(replaced).not.toHaveProperty('accessToken');
    await save({ on: false });
    expect(await page()).toMatchObject({ connectionId: made });
  });

  it('counts an ask for the App again once it was turned off, although its own sign-in was left on', async () => {
    setAdapterForTests(adapter());
    await turnOn();
    const ask = () => recordAppAsk({ name: `Attio ${tag}`, personKey: `asker-${tag}` });
    try {
      expect(await ask()).toEqual({ counted: false, reason: 'exists' });
      await changeReadyMadeApps({ apps: { [KEY]: { enabled: false } } }, boss);
      forgetOverrides();
      forgetProviderRows();
      expect((await availableAsks([])).keys).not.toContain(`attio ${tag}`);
      expect(await ask()).toEqual({ counted: true });
    } finally {
      await changeReadyMadeApps({ apps: { [KEY]: null } }, boss);
      await prisma.appAsk.deleteMany({ where: { nameKey: `attio ${tag}` } });
    }
  });

  it('looks at a saved address before turning it on again, keeps its client, and leaves it off when it no longer signs in', async () => {
    await turnOn();
    const client = (await entry())!.authConfig;
    await save({ on: false });
    mockApp.mockImplementation(async () => new Response('', { status: 404 }));
    expect((await turnOn()).status).toBe(422);
    expect(await entry()).toMatchObject({ ownSignInOn: false, authConfig: client });
    mockApp.mockReset();
    appAnswers();
    expect((await turnOn()).status).toBe(200);
    expect(await entry()).toMatchObject({ ownSignInOn: true, authConfig: client });
    expect(mockApp.mock.calls.map(([url]) => url).filter((url: string) => url.endsWith('/register'))).toEqual([]);
  });

  it('keeps its client when turned on again, and takes what else the address says about its sign-in now', async () => {
    await turnOn();
    const stored = async () => JSON.parse(decryptApiKey((await entry())!.authConfig!)) as Record<string, unknown>;
    const registered = await stored();
    await prisma.appCatalogEntry.update({ where: { key: KEY }, data: { authConfig: encryptApiKey(JSON.stringify({ ...registered, scopes: 'old', scopesSupported: ['old'], issuer: 'https://old.example', revocationUrl: 'https://old.example/revoke' })) } });
    await save({ on: false });
    mockApp.mockClear();
    expect((await turnOn()).status).toBe(200);
    expect(await stored()).toEqual(registered);
    expect(mockApp.mock.calls.map(([url]) => url).filter((url: string) => url.endsWith('/register'))).toEqual([]);
  });

  it('keeps a kept setup when it could not be checked', async () => {
    await turnOn();
    const issuer = 'https://id.parent.example/tenant';
    const stored = async () => JSON.parse(decryptApiKey((await entry())!.authConfig!)) as Record<string, unknown>;
    const kept = { ...(await stored()), issuer, revocationUrl: `https://auth.${tag}.example/revoke` };
    await prisma.appCatalogEntry.update({ where: { key: KEY }, data: { authConfig: encryptApiKey(JSON.stringify(kept)) } });
    await save({ on: false });
    const answers = mockApp.getMockImplementation()!;
    mockApp.mockImplementation(async (url: string, init?: unknown) => {
      if (url.startsWith('https://id.parent.example/')) return new Response('', { status: 503 });
      const response = await answers(url, init);
      return url.endsWith('/.well-known/oauth-authorization-server') && response.ok ? new Response(JSON.stringify({ ...(await response.json()), issuer }), { headers: { 'content-type': 'application/json' } }) : response;
    });
    expect((await turnOn()).status).toBe(200);
    expect(await entry()).toMatchObject({ ownSignInOn: true });
    expect(await stored()).toEqual(kept);
  });

  it('does not write over codes saved while the address was being asked', async () => {
    await turnOn();
    await save({ on: false });
    const newer = encryptApiKey(JSON.stringify({ ...JSON.parse(decryptApiKey((await entry())!.authConfig!)), clientId: 'saved-meanwhile' }));
    const answers = mockApp.getMockImplementation()!;
    mockApp.mockImplementation(async (url: string, init?: unknown) => {
      await prisma.appCatalogEntry.update({ where: { key: KEY }, data: { authConfig: newer } });
      return answers(url, init);
    });
    expect(await turnOn()).toEqual({ status: 422, body: expect.objectContaining({ code: 'changed' }) });
    expect((await entry())!.authConfig).toBe(newer);
  });

  it('leaves what was said about codes when saving them again fails', async () => {
    appAnswers({ register: false });
    const codes = { clientId: `mine-${tag}`, clientSecret: 'very-secret' };
    await save({ on: true, serverUrl: ADDRESS, ...codes });
    await tellCodesEnded({ ...codes, tokenUrl: `https://auth.${tag}.example/token` });
    const told = () => prisma.userNotice.count({ where: { userId: boss, kind: 'app-codes-ended' } });
    expect(await told()).toBe(1);
    // The database refuses the write of this App's row
    const name = `refuse_${KEY.replace(/[^a-z0-9]/gi, '_')}`;
    await prisma.$executeRawUnsafe(`CREATE FUNCTION "${name}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER "${name}" BEFORE UPDATE ON app_catalog_entries FOR EACH ROW WHEN (OLD.key = '${KEY}') EXECUTE FUNCTION "${name}"()`);
    try {
      expect((await save({ on: true, serverUrl: ADDRESS, ...codes })).status).toBe(500);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER "${name}" ON app_catalog_entries`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION "${name}"()`);
    }
    expect(await told()).toBe(1);
    await prisma.userNotice.deleteMany({ where: { userId: boss, kind: 'app-codes-ended' } });
  });

  it('gives a new issuer or a new address for ending sign-ins to the next sign-in', async () => {
    await turnOn();
    const made = (await connect()).body.id!;
    const read = JSON.parse(decryptApiKey((await entry())!.authConfig!)) as Record<string, unknown>;
    for (const changed of [{ issuer: `https://id.${tag}.example` }, { revocationUrl: `https://auth.${tag}.example/revoke` }]) {
      Object.assign(read, changed);
      await prisma.appCatalogEntry.update({ where: { key: KEY }, data: { authConfig: encryptApiKey(JSON.stringify(read)) } });
      await connect();
      expect((await kept(made)).config).toMatchObject(changed);
    }
  });

  it('is kept as a row that is off to the App list, which cannot show, change or remove it', async () => {
    await turnOn();
    const made = (await entry())!;
    expect(made.enabled).toBe(false);
    expect((await listCatalogForAdmin()).map((one) => one.key)).not.toContain(KEY);
    expect(await changeCatalogEntry(made.id, { enabled: true })).toBeNull();
    expect(await removeCatalogEntry(made.id)).toBe(false);
    expect(await entry()).toMatchObject({ enabled: false, ownSignInOn: true });
  });

  it('gives no ticket for a setup that was changed after it was read', async () => {
    await turnOn();
    const made = (await connect()).body.id!;
    const read = (await kept(made)).row.authConfig;
    await prisma.appConnection.update({ where: { id: made }, data: { authConfig: encryptApiKey(JSON.stringify({ clientId: 'another' })) } });
    expect(await beginConnectionSignIn(made, read)).toBeNull();
    expect(await beginConnectionSignIn(made, (await kept(made)).row.authConfig)).not.toBeNull();
  });

  it('says an https address whose sign-in is not https is not secure', async () => {
    appAnswers({ base: `http://auth.${tag}.example` });
    expect((await turnOn()).status).toBe(409);
    // No registration over http, whatever was accepted: the client's secret would come back over it
    expect((await save({ on: true, serverUrl: ADDRESS, acceptInsecure: true })).body.code).toBe('register');
    expect(mockApp.mock.calls.map(([url]) => url).filter((url: string) => url.endsWith('/register'))).toEqual([]);
    expect((await save({ on: true, serverUrl: ADDRESS, clientId: 'mine', acceptInsecure: true })).status).toBe(200);
    setAdapterForTests(adapter());
    expect((await page()).ownSignIn).toEqual({ host: `mcp.${tag}.example`, secure: false });
    expect((await offerableForBrick(brick, `sara-${tag}`, `attio ${tag}`))!.find((app) => app.key === KEY)?.ownSignIn).toEqual({ host: `mcp.${tag}.example`, secure: false });
  });

  it('tells a chat card where it connects, and leaves it off the one-tap list until then', async () => {
    setAdapterForTests(adapter());
    await turnOn();
    const offer = async () => (await offerableForBrick(brick, `sara-${tag}`, `attio ${tag}`))!.find((app) => app.key === KEY);
    expect((await offer())?.ownSignIn).toEqual({ host: `mcp.${tag}.example`, secure: true });
    expect((await listReadyMadeForPerson(sara)).map((app) => app.key)).not.toContain(KEY);
    await signedIn((await connect()).body.id!);
    expect((await offer())?.ownSignIn).toBeUndefined();
  });

  it('stops a connection made with it when the App is switched off or Apps are paused', async () => {
    setAdapterForTests(adapter());
    await turnOn();
    const made = (await connect()).body.id!;
    await signedIn(made);
    const grant = (await grantToBrick(sara, made, brick))!;
    const tryUse = (callId: string) => checkAppUse(brick, grant.id, { forOwner: true, callId });
    expect(await tryUse(`a-${tag}`)).toMatchObject({ allowed: true });

    await pauseCapability('apps', boss);
    expect(await tryUse(`b-${tag}`)).toMatchObject({ allowed: false, reason: 'paused' });
    await resumeCapability('apps', boss);

    try {
      await changeReadyMadeApps({ apps: { [KEY]: { enabled: false } } }, boss);
      forgetOverrides();
      forgetProviderRows();
      expect(await tryUse(`c-${tag}`)).toMatchObject({ allowed: false, reason: 'off' });
      expect((await listConnections(sara)).find((one) => one.id === made)?.switchedOff).toBe(true);
    } finally {
      await changeReadyMadeApps({ apps: { [KEY]: null } }, boss);
    }
  });

  it('signs a lost sign-in in again at the address as it is now', async () => {
    setAdapterForTests(adapter());
    await turnOn();
    const made = (await connect()).body.id!;
    await signedIn(made);
    await prisma.appConnection.update({ where: { id: made }, data: { signInLostAt: new Date() } });
    const moved = `https://mcp2.${tag}.example/mcp`;
    expect((await save({ on: true, serverUrl: moved })).status).toBe(200);
    asSara();
    const started = await (await startSignIn(request(`/api/me/apps/${made}/sign-in`), params({ connectionId: made }))).json();
    expect(new URL(started.authorizeUrl).searchParams.get('resource')).toBe(moved);
    expect(await prisma.appConnection.findUnique({ where: { id: made } })).toMatchObject({ serverUrl: moved });
  });

  it('signs in again from a Brick’s own page at the address as it is now', async () => {
    setAdapterForTests(adapter());
    await turnOn();
    const made = (await connect()).body.id!;
    await signedIn(made);
    const grant = (await grantToBrick(sara, made, brick))!;
    await prisma.appConnection.update({ where: { id: made }, data: { signInLostAt: new Date() } });
    const moved = `https://mcp2.${tag}.example/mcp`;
    expect((await save({ on: true, serverUrl: moved })).status).toBe(200);
    asSara();
    const started = await (await startBrickSignIn(request(`/api/bots/${brick}/mcp-servers/${grant.id}/oauth/start`), params({ id: brick, serverId: grant.id }))).json();
    expect(new URL(started.authorizeUrl).searchParams.get('resource')).toBe(moved);
    expect(await prisma.appConnection.findUnique({ where: { id: made } })).toMatchObject({ serverUrl: moved });
  });

  const kept = async (id: string) => {
    const row = (await prisma.appConnection.findUnique({ where: { id } }))!;
    return { row, config: JSON.parse(decryptApiKey(row.authConfig!)) as Record<string, unknown> };
  };

  it('takes new codes when its person signs in again, and keeps the sign-in that works until then', async () => {
    setAdapterForTests(adapter());
    appAnswers({ register: false });
    await save({ on: true, serverUrl: ADDRESS, clientId: 'first', clientSecret: 'first-secret' });
    const made = (await connect()).body.id!;
    const before = await kept(made);
    await prisma.appConnection.update({ where: { id: made }, data: { authConfig: encryptApiKey(JSON.stringify({ ...before.config, accessToken: 'token', refreshToken: 'refresh' })) } });
    await save({ on: true, serverUrl: ADDRESS, clientId: 'second', clientSecret: 'second-secret' });

    // "Connect" alone leaves a sign-in that works as it is
    await connect();
    expect((await kept(made)).config).toMatchObject({ clientId: 'first', accessToken: 'token' });

    const generation = (await kept(made)).row.signInGeneration;
    asSara();
    const started = await (await startSignIn(request(`/api/me/apps/${made}/sign-in`), params({ connectionId: made }))).json();
    expect(new URL(started.authorizeUrl).searchParams.get('client_id')).toBe('second');
    const after = await kept(made);
    // The tokens stay beside the client they were given to, and the new setup waits to be signed in with
    expect(after.config).toMatchObject({ clientId: 'first', clientSecret: 'first-secret', accessToken: 'token', refreshToken: 'refresh', next: { clientId: 'second', clientSecret: 'second-secret' } });
    // Writing the new setup and beginning the sign-in each move the count: a sign-in begun on the old setup cannot finish on the new one
    expect(after.row.signInGeneration).toBe(generation + 2);
  });

  /** Signed in with the App, then asked to sign in again after a super admin moved it. */
  const signInAgain = async (id: string) => {
    asSara();
    const started = await (await startSignIn(request(`/api/me/apps/${id}/sign-in`), params({ connectionId: id }))).json();
    return new URL(started.authorizeUrl);
  };
  const comeBack = async (authorize: URL) => {
    mockOutbound.allow = true;
    global.fetch = jest.fn(async () => json({ access_token: 'new-token', refresh_token: 'new-refresh', expires_in: 3600 })) as unknown as typeof fetch;
    asSara();
    return signInReturn(request(`/api/oauth/mcp-callback?code=abc&state=${encodeURIComponent(authorize.searchParams.get('state')!)}`));
  };

  it('keeps a sign-in that works at its own address until the one at the App’s new address is finished', async () => {
    await turnOn();
    const made = (await connect()).body.id!;
    await signedIn(made);
    const moved = `https://mcp2.${tag}.example/mcp`;
    expect((await save({ on: true, serverUrl: moved })).status).toBe(200);

    const first = await signInAgain(made);
    expect(first.searchParams.get('resource')).toBe(moved);
    // Left half way: the address and the tokens are the ones that work
    const half = await kept(made);
    expect(half.row.serverUrl).toBe(ADDRESS);
    expect(half.config).toMatchObject({ accessToken: 'token', tokenUrl: 'https://a.example/t', next: { serverUrl: moved, tokenUrl: `https://auth.${tag}.example/token` } });

    const back = await comeBack(await signInAgain(made));
    expect(back.headers.get('location') ?? (await back.text())).toContain('success');
    const done = await kept(made);
    expect(done.row.serverUrl).toBe(moved);
    expect(done.config).toMatchObject({ accessToken: 'new-token', tokenUrl: `https://auth.${tag}.example/token` });
    expect(done.config).not.toHaveProperty('next');
    expect(done.config).not.toHaveProperty('serverUrl');
  });

  it('moves a connection only to an address a super admin saved for its App', async () => {
    await turnOn();
    const made = (await connect()).body.id!;
    await signedIn(made);
    await save({ on: true, serverUrl: `https://mcp2.${tag}.example/mcp` });
    const authorize = await signInAgain(made);
    // The App moved again while the person was on its page: that sign-in is for an address it no longer has
    await save({ on: true, serverUrl: `https://mcp3.${tag}.example/mcp` });
    const back = await comeBack(authorize);
    expect(back.headers.get('location') ?? (await back.text())).not.toContain('oauth=success');
    expect(global.fetch).not.toHaveBeenCalled();
    expect((await kept(made)).row.serverUrl).toBe(ADDRESS);
    expect((await kept(made)).config).toMatchObject({ accessToken: 'token' });
  });

  it('keeps a sign-in that works beside a new token address at the same server', async () => {
    await turnOn();
    const made = (await connect()).body.id!;
    await signedIn(made);
    const elsewhere = `https://auth2.${tag}.example`;
    appAnswers({ base: elsewhere });
    await save({ on: true, serverUrl: ADDRESS });
    await signInAgain(made);
    expect((await kept(made)).config).toMatchObject({ accessToken: 'token', tokenUrl: 'https://a.example/t', next: { tokenUrl: `${elsewhere}/token` } });
  });

  it.each(['back to its old address', 'on to a third address'])('can still be signed in again after the App moved %s and its own sign-in was turned off', async (where) => {
    await turnOn();
    const made = (await connect()).body.id!;
    await signedIn(made);
    await save({ on: true, serverUrl: `https://mcp2.${tag}.example/mcp` });
    await signInAgain(made); // left half way
    await save({ on: true, serverUrl: where.startsWith('back') ? ADDRESS : `https://mcp3.${tag}.example/mcp` });
    await save({ on: false });
    const back = await comeBack(await signInAgain(made));
    expect(back.headers.get('location') ?? (await back.text())).toContain('oauth=success');
  });

  it('signs in a connection whose typed settings name a serverUrl of their own', async () => {
    const own = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Mine', serverUrl: `https://mine.${tag}.example/mcp`, authType: 'oauth', source: 'link', authConfig: encryptApiKey(JSON.stringify({ clientId: 'c', authorizeUrl: `https://mine.${tag}.example/a`, tokenUrl: `https://mine.${tag}.example/t`, serverUrl: `https://mine.${tag}.example/` })) } });
    const authorize = await signInAgain(own.id);
    expect(authorize.searchParams.get('resource')).toBe(own.serverUrl);
    const back = await comeBack(authorize);
    expect(back.headers.get('location') ?? (await back.text())).toContain('oauth=success');
  });

  it('keeps a choice saved while another save was still asking the address', async () => {
    // The other super admin's save: off over a sign-in that is on, on where there was none, and off where there was none
    for (const [before, after] of [[false, true], [true, false], [false, false]]) {
      await prisma.appCatalogEntry.deleteMany({ where: { key: KEY } });
      if (before) await turnOn();
      appAnswers();
      const answers = mockApp.getMockImplementation()!;
      let other: (() => Promise<unknown>) | null = async () => {
        // It lands while this one is still out at the App
        if (after) await turnOn();
        else await save({ on: false });
      };
      mockApp.mockImplementation(async (url: string, init?: unknown) => {
        const now = other;
        other = null;
        await now?.();
        return answers(url, init);
      });
      const slow = await save({ on: true, serverUrl: `https://mcp2.${tag}.example/mcp` });
      expect(slow).toEqual({ status: 422, body: expect.objectContaining({ code: 'changed' }) });
      expect(await entry()).toMatchObject({ serverUrl: before || after ? ADDRESS : '', ownSignInOn: after });
    }
    // The row an early off leaves behind reads as nothing saved, and the sign-in can be turned on over it
    expect((await readOwnSignIn(KEY))).toMatchObject({ on: false, address: '', hasClient: false });
    expect((await ownSignIns([KEY])).has(KEY)).toBe(false);
    expect((await demandReport(30)).apps.map((app) => app.key)).not.toContain(KEY);
    appAnswers();
    expect((await turnOn()).body.on).toBe(true);
  });

  it('lets the key be added to our own list after an off saved before anything was set up', async () => {
    const link = `https://own.${tag}.example/mcp`;
    // The test's key has an underscore, which a key typed on our own list may not: it is set after the form's check
    const add = () => addCatalogEntry({ ...catalogEntrySchema.parse({ key: 'own', name: `Own ${tag}`, blurb: 'Our own', serverUrl: link, authType: 'none' }), key: KEY });
    // A first save is still asking the address: one that started after the off, and one that started before it
    for (const offFirst of [true, false]) {
      await prisma.appCatalogEntry.deleteMany({ where: { key: KEY } });
      if (offFirst) await save({ on: false });
      appAnswers();
      const answers = mockApp.getMockImplementation()!;
      let other: (() => Promise<unknown>) | null = async () => {
        if (!offFirst) await save({ on: false });
        expect(await add()).toMatchObject({ key: KEY, serverUrl: link });
      };
      mockApp.mockImplementation(async (url: string, init?: unknown) => {
        const now = other;
        other = null;
        await now?.();
        return answers(url, init);
      });
      expect(await turnOn()).toEqual({ status: 422, body: expect.objectContaining({ code: 'changed' }) });
      expect((await listCatalogForAdmin()).filter((row) => row.key === KEY)).toHaveLength(1);
      expect(await entry()).toMatchObject({ ownSignIn: false, serverUrl: link });
    }
    // An App that has, or had, its own sign-in keeps its key
    await prisma.appCatalogEntry.deleteMany({ where: { key: KEY } });
    appAnswers();
    await turnOn();
    await save({ on: false });
    expect(await add()).toBe('taken');
    expect(await entry()).toMatchObject({ ownSignIn: true, serverUrl: ADDRESS });
  });

  it('answers as if it did not exist while the ready-made Apps are off', async () => {
    setAdapterForTests(null);
    asBoss();
    expect((await readSignIn(request(`/api/admin/apps-sign-in/${KEY}`), params({ key: KEY }))).status).toBe(404);
    expect((await turnOn()).status).toBe(404);
    expect((await checkAddress(request(`/api/admin/apps-sign-in/${KEY}`, { method: 'POST', body: { address: ADDRESS } }), params({ key: KEY }))).status).toBe(404);
    expect(mockApp).not.toHaveBeenCalled();
    expect(await entry()).toBeNull();
  });

  it('leaves unsupported registrations and manual combinations unsaved', async () => {
    appAnswers({ methods: ['private_key_jwt'] });
    expect((await turnOn()).status).toBe(422);
    expect(await entry()).toBeNull();
    expect((await save({ on: true, serverUrl: ADDRESS, clientId: 'mine', clientSecret: 'example' })).status).toBe(422);
    expect(await entry()).toBeNull();
  });

  it('keeps the token authority’s disconnect settings on save and checks them again on refresh', async () => {
    const base = `https://auth.${tag}.example`;
    let endpoint = `${base}/revoke`;
    const answer = mockApp.getMockImplementation()!;
    mockApp.mockImplementation(async (url: string, init?: unknown) => {
      if (!url.endsWith('/.well-known/oauth-authorization-server')) return answer(url, init);
      return json({ authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
        token_endpoint_auth_methods_supported: ['none'], revocation_endpoint: endpoint, revocation_endpoint_auth_methods_supported: ['client_secret_post'] });
    });
    const stored = async () => JSON.parse(decryptApiKey((await entry())!.authConfig!)) as Record<string, unknown>;
    expect((await turnOn()).status).toBe(200);
    expect(await stored()).toMatchObject({ revocationUrl: endpoint, revocationAuthMethod: 'client_secret_post' });
    endpoint = 'https://another.example/revoke';
    expect((await turnOn()).status).toBe(200);
    expect(await stored()).not.toHaveProperty('revocationUrl');
    expect(await stored()).not.toHaveProperty('revocationAuthMethod');
    await prisma.appCatalogEntry.deleteMany({ where: { key: KEY } });
    expect((await turnOn()).status).toBe(200);
    expect(await stored()).not.toHaveProperty('revocationUrl');
  });

  it('sends a typed secret the way the App says it takes it', async () => {
    const typed = async (methods: string[] | undefined) => {
      appAnswers({ register: false, methods: methods ?? null });
      await save({ on: true, serverUrl: ADDRESS, clientId: 'mine', clientSecret: 'very-secret' });
      return (JSON.parse(decryptApiKey((await entry())!.authConfig!)) as { tokenAuthMethod?: string }).tokenAuthMethod;
    };
    expect(await typed(['client_secret_basic'])).toBe('client_secret_basic');
    expect(await typed(undefined)).toBe('client_secret_basic');
    expect(await typed(['client_secret_basic', 'client_secret_post'])).toBeUndefined();
  });

  it('cannot be connected by the list’s own route, which does not check who may use the App', async () => {
    await turnOn();
    asSara();
    const response = await addApp(request('/api/me/apps', { method: 'POST', body: { catalogKey: KEY } }));
    expect(response.status).toBe(404);
    expect(await prisma.appConnection.count({ where: { ownerId: sara } })).toBe(0);
  });

  it('says nothing of its own sign-in to a person whose ready-made one was lost, since that is made again the ready-made way', async () => {
    setAdapterForTests(adapter());
    const old = await createConnection(sara, { name: 'Attio', serverUrl: 'https://ready.example/mcp', authType: 'none', authConfig: undefined, source: 'ready_made', providerToolkit: KEY, providerAccountId: `ca_${tag}`, connectKind: 'key' });
    await prisma.appConnection.update({ where: { id: old.id }, data: { providerConfirmedAt: new Date(), signInLostAt: new Date() } });
    await turnOn();
    const shown = await page();
    expect(shown).toMatchObject({ connect: 'key', connectionId: old.id });
    expect(shown.ownSignIn).toBeUndefined();
    const offer = (await offerableForBrick(brick, `sara-${tag}`, `attio ${tag}`))!.find((app) => app.key === KEY);
    expect(offer).toMatchObject({ connectionId: old.id, connected: false });
    expect(offer?.ownSignIn).toBeUndefined();
  });

  it('keeps pending sign-ins out of the old list and includes them once the provider confirms them', async () => {
    const ready = adapter();
    setAdapterForTests(ready);
    const late = await createConnection(sara, { name: 'Attio', serverUrl: 'https://ready.example/mcp', authType: 'none', authConfig: undefined, source: 'ready_made', providerToolkit: KEY, providerAccountId: `ca_${tag}`, connectKind: 'signIn' });
    await turnOn();
    expect((await listReadyMadeForPerson(sara)).map((row) => row.key)).not.toContain(KEY);
    (ready.connectionStatus as jest.Mock).mockResolvedValue('active');
    expect(await listReadyMadeForPerson(sara)).toContainEqual(expect.objectContaining({ key: KEY, connectionId: late.id }));
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: late.id } })).providerConfirmedAt).toBeInstanceOf(Date);
  });

  it('returns a retryable answer when the ready-made check misses the page deadline and still records its late answer', async () => {
    const ready = adapter();
    let finish!: (status: 'active') => void;
    const answer = new Promise<'active'>((resolve) => { finish = resolve; });
    (ready.connectionStatus as jest.Mock).mockReturnValue(answer);
    setAdapterForTests(ready);
    const late = await createConnection(sara, { name: 'Attio', serverUrl: 'https://ready.example/mcp', authType: 'none', authConfig: undefined, source: 'ready_made', providerToolkit: KEY, providerAccountId: `ca_${tag}`, connectKind: 'signIn' });
    await turnOn();
    asSara();
    detailTimesForTests({ keepMs: 0, waitMs: 20 });
    try {
      const result = await appPage(request(`/api/me/apps/directory/${KEY}`), params({ key: KEY }));
      expect(result.status).toBe(503);
      expect(await result.json()).toEqual({ error: 'unavailable' });
    } finally {
      finish('active');
      detailTimesForTests({ keepMs: 0, waitMs: 4_000 });
    }
    for (let attempt = 0; attempt < 50; attempt++) {
      if ((await prisma.appConnection.findUniqueOrThrow({ where: { id: late.id } })).providerConfirmedAt) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect((await page()).connectionId).toBe(late.id);
    expect(ready.connectionStatus).toHaveBeenCalledTimes(1);
  });

  it('counts an older ready-made sign-in finished late before offering its own', async () => {
    const ready = adapter();
    (ready.connectionStatus as jest.Mock).mockResolvedValue('active');
    setAdapterForTests(ready);
    const late = await createConnection(sara, { name: 'Attio', serverUrl: 'https://ready.example/mcp', authType: 'none', authConfig: undefined, source: 'ready_made', providerToolkit: KEY, providerAccountId: `ca_${tag}`, connectKind: 'signIn' });
    await turnOn();
    expect((await page()).connectionId).toBe(late.id);
  });
});

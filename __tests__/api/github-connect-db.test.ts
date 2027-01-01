/**
 * Connect GitHub for Bricks (game #2041), against a real database: a person connects their own GitHub through Universe's GitHub App,
 * Orbit keeps and renews the token, and a Brick works on GitHub as them through Orbit, without the token ever leaving it. Runs only
 * with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/api/github-connect-db.test.ts
 */
import crypto, { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest } from 'next/server';

const mockUser: { current: { id: string; email?: string | null; isSuperAdmin?: boolean } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));

import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { forgetGitHubApp, getGitHubApp, saveGitHubApp } from '@/lib/github/app';
import { gitHubToken, gitHubTokenRefused, readGitHubAuth } from '@/lib/github/connection';
import { GITHUB_TOOLS } from '@/lib/github/tools';
import { GET as catalog } from '@/app/api/me/apps/catalog/route';
import { POST as connectApp } from '@/app/api/me/apps/route';
import { GET as readApp, DELETE as disconnectApp } from '@/app/api/me/apps/[connectionId]/route';
import { GET as signIn } from '@/app/api/me/apps/[connectionId]/sign-in/route';
import { GET as callback } from '@/app/api/github/callback/route';
import { POST as finish } from '@/app/api/me/apps/github/finish/route';
import { GET as installed } from '@/app/api/github/installed/route';
import { POST as webhook } from '@/app/api/github/webhook/route';
import { POST as saveKey, DELETE as dropKey } from '@/app/api/me/apps/github/key/route';
import { POST as saveRepoKey, DELETE as dropRepoKey } from '@/app/api/me/apps/github/repo-key/route';
import { GET as lookAtAccess } from '@/app/api/me/apps/github/access/route';
import { POST as createPage } from '@/app/api/admin/github-app/create/route';
import { GET as created } from '@/app/api/admin/github-app/created/route';
import { GET as listServers } from '@/app/api/bots/[id]/mcp-servers/route';
import { POST as link } from '@/app/api/ready-made/link/route';
import { grantToBrick, readConnection } from '@/lib/app-connections';
import { GET as gitGet } from '@/app/api/git/[...path]/route';
import { checkGitKey } from '@/lib/github/git-relay';
import { MAX_REPO_KEYS, saveRepoKey as saveOneRepoKey } from '@/lib/github/access';
import { createBrick } from '@/lib/brick-create';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const SERVICE = `service-${tag}`;
const ADMIN = `admin-${tag}`;
const OPENER = 'https://play.example.com/brick';

const request = (path: string, init: { method?: string; body?: unknown; token?: string; raw?: string; headers?: Record<string, string> } = {}) =>
  new NextRequest(`https://orbit.example.com${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(init.token ? { authorization: `Bearer ${init.token}` } : {}), ...(init.headers ?? {}) },
    ...(init.raw !== undefined ? { body: init.raw } : init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
const params = <T extends Record<string, string | string[]>>(value: T) => ({ params: Promise.resolve(value) });

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };
/** A pretend GitHub: replies by method and address, and every request kept. */
function pretendGitHub(routes: Record<string, Reply | ((init: RequestInit) => Reply)>) {
  const calls: { key: string; init: RequestInit }[] = [];
  global.fetch = (async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url}`;
    calls.push({ key, init });
    const found = routes[key] ?? routes[key.split('?')[0]];
    if (!found) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    const reply = typeof found === 'function' ? found(init) : found;
    return new Response(reply.status === 204 ? null : JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200, headers: reply.headers });
  }) as unknown as typeof fetch;
  return calls;
}

const envBefore = { service: process.env.BOT_SERVICE_TOKEN, admin: process.env.ADMIN_API_TOKEN, url: process.env.ADMIN_API_URL, cors: process.env.CORS_ALLOWED_ORIGINS, key: process.env.ENCRYPTION_KEY };
const fetchBefore = global.fetch;
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

let sara = '';
let saraBrick = '';

async function makeApp() {
  await saveGitHubApp({ id: 77, slug: 'bawes-universe', client_id: 'Iv1.client', client_secret: 'app-secret', webhook_secret: 'hook-secret', pem: PEM, html_url: 'https://github.com/apps/bawes-universe' }, null, null);
}

/**
 * What the game does with GitHub's return: the return page hands the code and state to the window that opened the sign-in, which
 * finishes it with the person's own sign-in.
 */
async function finishFrom(back: Response, as = sara): Promise<Response> {
  const page = new URL(back.headers.get('location') as string);
  expect(page.origin + page.pathname).toBe('https://play.example.com/oauth-popup-callback.html');
  expect(page.searchParams.get('oauth')).toBe('github');
  mockUser.current = { id: as };
  return finish(request('/api/me/apps/github/finish', { method: 'POST', body: { state: page.searchParams.get('state'), code: page.searchParams.get('code') } }));
}

/** Connect, sign in and come back, as Sara: her GitHub connection's id. */
async function signedIn(installs = 1): Promise<string> {
  mockUser.current = { id: sara };
  const made = await connectApp(request('/api/me/apps', { method: 'POST', body: { catalogKey: 'github' } }));
  const { id } = await made.json();
  const started = await (await signIn(request(`/api/me/apps/${id}/sign-in?redirectUrl=${encodeURIComponent(OPENER)}`), params({ connectionId: id }))).json();
  const state = new URL(started.authorizeUrl).searchParams.get('state') as string;
  pretendGitHub({
    'POST https://github.com/login/oauth/access_token': { body: { access_token: 'ghu_first', refresh_token: 'ghr_first', expires_in: 28800, refresh_token_expires_in: 15897600 } },
    'GET https://api.github.com/user': { body: { login: 'sara-gh', id: 501 } },
    'GET https://api.github.com/user/installations': { body: { total_count: installs } },
  });
  expect((await finishFrom(await callback(request(`/api/github/callback?code=abc&state=${encodeURIComponent(state)}`)))).status).toBe(200);
  return id;
}

run('Connect GitHub for Bricks, in a real database', () => {
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = SERVICE;
    process.env.ADMIN_API_TOKEN = ADMIN;
    process.env.ADMIN_API_URL = 'https://orbit.example.com';
    process.env.CORS_ALLOWED_ORIGINS = 'https://play.example.com';
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
    sara = (await prisma.user.create({ data: { uuid: `sara-${tag}`, email: `sara-${tag}@example.test`, name: 'Sara' } })).id;
    saraBrick = (await createBrick({ ownerId: sara, name: 'Brick' })).id;
  });
  beforeEach(async () => {
    await prisma.appSetting.deleteMany({ where: { key: 'github-app' } });
    forgetGitHubApp();
  });
  afterEach(async () => {
    global.fetch = fetchBefore;
    mockUser.current = null;
    await prisma.appConnection.deleteMany({ where: { ownerId: sara } });
  });
  afterAll(async () => {
    await prisma.appSetting.deleteMany({ where: { key: 'github-app' } });
    await prisma.meterEvent.deleteMany({ where: { personId: sara } });
    forgetGitHubApp();
    await prisma.user.deleteMany({ where: { id: sara } });
    for (const [name, value] of [['BOT_SERVICE_TOKEN', envBefore.service], ['ADMIN_API_TOKEN', envBefore.admin], ['ADMIN_API_URL', envBefore.url], ['CORS_ALLOWED_ORIGINS', envBefore.cors], ['ENCRYPTION_KEY', envBefore.key]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await prisma.$disconnect();
  });

  it('offers no GitHub row of its own until the app is made, then offers it first to everyone', async () => {
    mockUser.current = { id: sara };
    const before = await (await catalog(request('/api/me/apps/catalog'))).json();
    expect(before.apps.some((app: { key: string }) => app.key === 'github')).toBe(false);
    expect((await connectApp(request('/api/me/apps', { method: 'POST', body: { catalogKey: 'github' } }))).status).toBe(404);
    await makeApp();
    const after = await (await catalog(request('/api/me/apps/catalog'))).json();
    expect(after.apps[0]).toEqual({ key: 'github', name: 'GitHub', blurb: 'Code, pull requests, issues and CI', icon: 'github', connectionId: null });
  });

  it('the setup page gets the whole form for the organization, for a super admin only, and the return keeps the app', async () => {
    mockUser.current = { id: sara, isSuperAdmin: false };
    expect((await createPage(request('/api/admin/github-app/create', { method: 'POST', body: {} }))).status).toBe(403);
    mockUser.current = { id: sara, isSuperAdmin: true };
    const form = await (await createPage(request('/api/admin/github-app/create', { method: 'POST', body: {} }))).json();
    expect(form.action).toMatch(/^https:\/\/github\.com\/organizations\/BAWES-Universe\/settings\/apps\/new\?state=/);
    expect(JSON.parse(form.manifest)).toMatchObject({ name: 'BAWES Universe', callback_urls: ['https://orbit.example.com/api/github/callback'] });
    const state = new URL(form.action).searchParams.get('state') as string;

    // GitHub sends them back with no Orbit sign-in: the state is the proof, and they must still be a super admin
    const calls = pretendGitHub({
      'POST https://api.github.com/app-manifests/the-code/conversions': { status: 201, body: { id: 77, slug: 'bawes-universe', client_id: 'Iv1.client', client_secret: 'app-secret', webhook_secret: 'hook-secret', pem: PEM, html_url: 'https://github.com/apps/bawes-universe' } },
    });
    const adminsBefore = process.env.SUPER_ADMINS;
    try {
      process.env.SUPER_ADMINS = 'someone-else@example.test';
      expect((await created(request(`/api/admin/github-app/created?code=the-code&state=${encodeURIComponent(state)}`))).status).toBe(403);
      expect((await created(request(`/api/admin/github-app/created?code=the-code&state=made-up`))).status).toBe(400);
      expect(calls).toHaveLength(0);
      process.env.SUPER_ADMINS = `sara-${tag}@example.test`;
      expect((await created(request(`/api/admin/github-app/created?code=the-code&state=${encodeURIComponent(state)}`))).status).toBe(200);
    } finally {
      if (adminsBefore === undefined) delete process.env.SUPER_ADMINS;
      else process.env.SUPER_ADMINS = adminsBefore;
    }
    forgetGitHubApp();
    expect(await (await createPage(request('/api/admin/github-app/create', { method: 'POST', body: {} }))).json()).toEqual({ existing: { slug: 'bawes-universe', url: 'https://github.com/apps/bawes-universe', appId: expect.any(Number) } });
  });

  it('a second setup page started before the app was made never replaces it; replacing it on purpose does', async () => {
    mockUser.current = { id: sara, isSuperAdmin: true };
    const stateOf = async (body: unknown) => new URL((await (await createPage(request('/api/admin/github-app/create', { method: 'POST', body }))).json()).action).searchParams.get('state') as string;
    const firstTab = await stateOf({});
    const secondTab = await stateOf({});
    const conversion = (id: number) => ({ status: 201, body: { id, slug: `app-${id}`, client_id: `Iv1.${id}`, client_secret: 'app-secret', webhook_secret: null, pem: PEM, html_url: `https://github.com/apps/app-${id}` } });
    const calls = pretendGitHub({
      'POST https://api.github.com/app-manifests/one/conversions': conversion(77),
      'POST https://api.github.com/app-manifests/two/conversions': conversion(78),
      'POST https://api.github.com/app-manifests/three/conversions': conversion(79),
    });
    const adminsBefore = process.env.SUPER_ADMINS;
    try {
      process.env.SUPER_ADMINS = `sara-${tag}@example.test`;
      expect((await created(request(`/api/admin/github-app/created?code=one&state=${encodeURIComponent(firstTab)}`))).status).toBe(200);
      // The other tab, finished later: refused before its code is spent, and the app everyone signs in through is kept
      expect((await created(request(`/api/admin/github-app/created?code=two&state=${encodeURIComponent(secondTab)}`))).status).toBe(409);
      expect(calls.map((call) => call.key)).toEqual(['POST https://api.github.com/app-manifests/one/conversions']);
      forgetGitHubApp();
      expect((await getGitHubApp())?.appId).toBe(77);
      // "Set it up again", asked in so many words, replaces the app it saw
      const replace = await stateOf({ again: true });
      expect((await created(request(`/api/admin/github-app/created?code=three&state=${encodeURIComponent(replace)}`))).status).toBe(200);
      forgetGitHubApp();
      expect((await getGitHubApp())?.appId).toBe(79);
      // ...and only that one: a replace started before it is now out of date
      expect(await saveGitHubApp(conversion(80).body, sara, 77)).toBeNull();
    } finally {
      if (adminsBefore === undefined) delete process.env.SUPER_ADMINS;
      else process.env.SUPER_ADMINS = adminsBefore;
    }
  });

  it('setting up again while the kept app’s secrets cannot be read replaces that app, and is not refused as another setup', async () => {
    mockUser.current = { id: sara, isSuperAdmin: true };
    await prisma.appSetting.create({ data: { key: 'github-app', value: { appId: 123, slug: 'old', clientId: 'Iv1.old', htmlUrl: 'https://github.com/apps/old', secrets: 'cannot-be-decrypted' } } });
    forgetGitHubApp();
    const form = await (await createPage(request('/api/admin/github-app/create', { method: 'POST', body: {} }))).json();
    // The page is told which app this form replaces: the kept one, though its secrets cannot be read
    expect(form.replaces).toBe(123);
    const state = new URL(form.action).searchParams.get('state') as string;
    pretendGitHub({ 'POST https://api.github.com/app-manifests/fresh/conversions': { status: 201, body: { id: 124, slug: 'new', client_id: 'Iv1.new', client_secret: 'app-secret', webhook_secret: null, pem: PEM, html_url: 'https://github.com/apps/new' } } });
    const adminsBefore = process.env.SUPER_ADMINS;
    try {
      process.env.SUPER_ADMINS = `sara-${tag}@example.test`;
      expect((await created(request(`/api/admin/github-app/created?code=fresh&state=${encodeURIComponent(state)}`))).status).toBe(200);
    } finally {
      if (adminsBefore === undefined) delete process.env.SUPER_ADMINS;
      else process.env.SUPER_ADMINS = adminsBefore;
    }
    forgetGitHubApp();
    expect((await getGitHubApp())?.appId).toBe(124);
  });

  it('the setup replaces the app it saw, and never one that another setup saved after it looked: the app and its id come from one read', async () => {
    mockUser.current = { id: sara, isSuperAdmin: true };
    forgetGitHubApp();
    await prisma.appSetting.create({ data: { key: 'github-app', value: { appId: 55, slug: 'other', clientId: 'Iv1.other', htmlUrl: 'https://github.com/apps/other', secrets: 'cannot-be-decrypted' } } });
    // The first look finds nothing (nothing was kept yet); another setup then saves its app. A second look would see that app and name it as the one to replace
    const real = prisma.appSetting.findUnique.bind(prisma.appSetting);
    const spy = jest.spyOn(prisma.appSetting, 'findUnique').mockImplementationOnce((() => Promise.resolve(null)) as never).mockImplementation(real as never);
    let form: { action: string; replaces: number | null };
    try {
      form = await (await createPage(request('/api/admin/github-app/create', { method: 'POST', body: { again: true } }))).json();
    } finally {
      spy.mockRestore();
    }
    const state = JSON.parse(decryptApiKey(new URL(form.action).searchParams.get('state') as string)) as { replaces: number | null };
    // Set out to make the first app: the return then refuses it (another setup finished first) instead of replacing that one
    expect(state.replaces).toBeNull();
    // And the page is told the same: nothing to wait out but a new app
    expect(form.replaces).toBeNull();
  });

  it('connects once, signs in on GitHub with PKCE, keeps the token in Orbit and sends a person with no install on to pick where it works', async () => {
    await makeApp();
    mockUser.current = { id: sara };
    const first = await connectApp(request('/api/me/apps', { method: 'POST', body: { catalogKey: 'github' } }));
    expect(first.status).toBe(201);
    const { id } = await first.json();
    expect((await connectApp(request('/api/me/apps', { method: 'POST', body: { catalogKey: 'github' } }))).status).toBe(200);
    const started = await (await signIn(request(`/api/me/apps/${id}/sign-in?redirectUrl=${encodeURIComponent(OPENER)}`), params({ connectionId: id }))).json();
    const url = new URL(started.authorizeUrl);
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('Iv1.client');
    expect(url.searchParams.get('redirect_uri')).toBe('https://orbit.example.com/api/github/callback');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('resource')).toBeNull();

    const calls = pretendGitHub({
      'POST https://github.com/login/oauth/access_token': { body: { access_token: 'ghu_1', refresh_token: 'ghr_1', expires_in: 28800, refresh_token_expires_in: 15897600 } },
      'GET https://api.github.com/user': { body: { login: 'sara-gh', id: 501 } },
      'GET https://api.github.com/user/installations': { body: { total_count: 0 } },
    });
    const back = await callback(request(`/api/github/callback?code=abc&state=${encodeURIComponent(url.searchParams.get('state') as string)}`));
    // GitHub's return carries no sign-in of ours: nothing is exchanged there, the code goes on to the window that opened it
    expect(back.status).toBe(307);
    expect(calls).toHaveLength(0);
    // Someone else holding this return (a sign-in address sent to them) cannot finish it
    const other = await prisma.user.create({ data: { uuid: `someone-else-${tag}`, email: `someone-else-${tag}@example.test`, name: 'Someone else' } });
    const stranger = await finishFrom(back, other.id);
    await prisma.user.delete({ where: { id: other.id } });
    expect(stranger.status).toBe(404);
    expect(calls).toHaveLength(0);
    const finished = await finishFrom(back);
    expect(finished.status).toBe(200);
    const answer = await finished.json();
    expect(answer.id).toBe(id);
    const install = new URL(answer.installUrl);
    expect(install.origin + install.pathname).toBe('https://github.com/apps/bawes-universe/installations/new');
    const exchange = new URLSearchParams(String(calls[0].init.body));
    expect(Object.fromEntries(exchange)).toMatchObject({ client_id: 'Iv1.client', client_secret: 'app-secret', grant_type: 'authorization_code', code: 'abc' });
    expect(exchange.get('code_verifier')).toBeTruthy();

    const row = await prisma.appConnection.findUniqueOrThrow({ where: { id } });
    expect(row.authConfig).not.toContain('ghu_1');
    expect(readGitHubAuth(row)).toMatchObject({ provider: 'github', accessToken: 'ghu_1', refreshToken: 'ghr_1', login: 'sara-gh', githubId: 501 });
    expect((await readConnection(id, sara))).toMatchObject({ source: 'github', connected: true, reconnectRequired: false, lendable: false });

    // Back from the install page: the window closes on the page that opened it
    const done = await installed(request(`/api/github/installed?installation_id=1&setup_action=install&state=${encodeURIComponent(install.searchParams.get('state') as string)}`));
    expect(done.headers.get('location')).toBe('https://play.example.com/oauth-popup-callback.html?oauth=success');

    // The same return again is refused before GitHub is asked: the ticket was used
    const asked = calls.length;
    const again = await finishFrom(await callback(request(`/api/github/callback?code=abc&state=${encodeURIComponent(url.searchParams.get('state') as string)}`)));
    expect(again.status).toBe(400);
    expect(await again.json()).toMatchObject({ code: 'sign_in_expired' });
    expect(calls).toHaveLength(asked);
    // A return Orbit did not make goes nowhere
    const madeUp = await callback(request('/api/github/callback?code=abc&state=made-up'));
    expect(new URL(madeUp.headers.get('location') as string).searchParams.get('message')).toBe('sign_in_expired');
  });

  it('closes the window at once when the app is already installed somewhere', async () => {
    await makeApp();
    mockUser.current = { id: sara };
    const { id } = await (await connectApp(request('/api/me/apps', { method: 'POST', body: { catalogKey: 'github' } }))).json();
    const started = await (await signIn(request(`/api/me/apps/${id}/sign-in?redirectUrl=${encodeURIComponent(OPENER)}`), params({ connectionId: id }))).json();
    pretendGitHub({
      'POST https://github.com/login/oauth/access_token': { body: { access_token: 'ghu_1', refresh_token: 'ghr_1', expires_in: 28800 } },
      'GET https://api.github.com/user': { body: { login: 'sara-gh', id: 501 } },
      'GET https://api.github.com/user/installations': { body: { total_count: 2 } },
    });
    const back = await callback(request(`/api/github/callback?code=abc&state=${encodeURIComponent(new URL(started.authorizeUrl).searchParams.get('state') as string)}`));
    const finished = await finishFrom(back);
    expect(await finished.json()).toEqual({ id });
  });

  it('a Brick gets GitHub through Orbit: no token is handed out, the tools are listed, a call runs once', async () => {
    await makeApp();
    const id = await signedIn();
    const grant = await grantToBrick(sara, id, saraBrick);
    expect(grant).toMatchObject({ lookUpSetting: 'rightAway', makeSetting: 'rightAway', changeSetting: 'rightAway', deleteSendSetting: 'rightAway' });

    const listed = await (await listServers(request(`/api/bots/${saraBrick}/mcp-servers`, { token: ADMIN }), params({ id: saraBrick }))).json();
    const server = (listed.servers ?? listed).find((s: { connectionId: string }) => s.connectionId === id);
    expect(server).toMatchObject({ readyMade: true });
    expect(server.authConfig).toBeUndefined();
    expect(JSON.stringify(listed)).not.toContain('ghu_first');
    // "Connected as name" on the App's page: the GitHub name, to its own person only, never to the bot server
    mockUser.current = null;
    const forBots = await (await listServers(request(`/api/bots/${saraBrick}/mcp-servers`, { token: ADMIN }), params({ id: saraBrick }))).json();
    expect(JSON.stringify(forBots)).not.toContain('"account"');
    mockUser.current = { id: sara };
    const own = await (await listServers(request(`/api/bots/${saraBrick}/mcp-servers`), params({ id: saraBrick }))).json();
    expect((own.servers ?? own).find((s: { connectionId: string }) => s.connectionId === id)).toMatchObject({ account: 'sara-gh' });

    const send = (message: Record<string, unknown>, callId?: string) =>
      link(request('/api/ready-made/link', { method: 'POST', token: SERVICE, body: { botId: saraBrick, serverId: grant!.id, forOwner: true, message, ...(callId ? { callId } : {}) } }));
    const opened = await (await send({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2024-11-05' } })).json();
    expect(JSON.parse(opened.body).result.serverInfo.name).toBe('github');
    const tools = JSON.parse((await (await send({ jsonrpc: '2.0', id: '1', method: 'tools/list' })).json()).body).result.tools;
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual(GITHUB_TOOLS.map((tool) => tool.name));

    const calls = pretendGitHub({
      'GET https://api.github.com/user': { body: { login: 'sara-gh', name: 'Sara' } },
      'POST https://api.github.com/repos/acme/tools/issues': { status: 201, body: { number: 7, html_url: 'https://github.com/acme/tools/issues/7' } },
    });
    const ran = await (await send({ jsonrpc: '2.0', id: '2', method: 'tools/call', params: { name: 'github_whoami', arguments: {} } }, 'call-1')).json();
    expect(JSON.parse(JSON.parse(ran.body).result.content[0].text)).toMatchObject({ login: 'sara-gh' });
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer ghu_first');
    // A look changes nothing, so the same call may run again; a change runs once
    expect((await send({ jsonrpc: '2.0', id: '2', method: 'tools/call', params: { name: 'github_whoami', arguments: {} } }, 'call-1')).status).toBe(200);
    const openIssue = { jsonrpc: '2.0', id: '4', method: 'tools/call', params: { name: 'github_create_issue', arguments: { repo: 'acme/tools', title: 'Broken' } } };
    expect((await send(openIssue, 'call-3')).status).toBe(200);
    expect((await send(openIssue, 'call-3')).status).toBe(409);
    expect(calls.filter((call) => call.key.startsWith('POST')).length).toBe(1);
    expect(await prisma.meterEvent.count({ where: { eventId: { startsWith: `github:${saraBrick}:` } } })).toBe(1);
    // Only its owner's Brick, and only tools it has
    expect((await send({ jsonrpc: '2.0', id: '3', method: 'tools/call', params: { name: 'something_else', arguments: {} } }, 'call-2')).status).toBe(400);
  });

  it('renews the token before it runs out, once, and asks for a new sign-in when GitHub refuses the renewal', async () => {
    await makeApp();
    const id = await signedIn();
    const row = await prisma.appConnection.findUniqueOrThrow({ where: { id } });
    const auth = readGitHubAuth(row)!;
    await prisma.appConnection.update({ where: { id }, data: { authConfig: encryptApiKey(JSON.stringify({ ...auth, expiresAt: Math.floor(Date.now() / 1000) + 60 })) } });

    const calls = pretendGitHub({ 'POST https://github.com/login/oauth/access_token': { body: { access_token: 'ghu_second', refresh_token: 'ghr_second', expires_in: 28800 } } });
    const [a, b] = await Promise.all([gitHubToken(id), gitHubToken(id)]);
    expect(a).toMatchObject({ status: 'ok', token: 'ghu_second' });
    expect(b).toMatchObject({ status: 'ok', token: 'ghu_second' });
    expect(calls).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(String(calls[0].init.body)))).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'ghr_first' });
    expect(readGitHubAuth(await prisma.appConnection.findUniqueOrThrow({ where: { id } }))).toMatchObject({ accessToken: 'ghu_second', refreshToken: 'ghr_second' });

    const renewed = readGitHubAuth(await prisma.appConnection.findUniqueOrThrow({ where: { id } }))!;
    await prisma.appConnection.update({ where: { id }, data: { authConfig: encryptApiKey(JSON.stringify({ ...renewed, expiresAt: Math.floor(Date.now() / 1000) - 10 })) } });
    pretendGitHub({ 'POST https://github.com/login/oauth/access_token': { body: { error: 'bad_refresh_token' } } });
    expect(await gitHubToken(id)).toMatchObject({ status: 'reconnect' });
    expect(await readConnection(id, sara)).toMatchObject({ connected: false, reconnectRequired: true });
  });

  it('asks for a new sign-in when GitHub refuses the renewal with a 4xx and its reason, and keeps the sign-in when it only fails', async () => {
    await makeApp();
    const id = await signedIn();
    const auth = readGitHubAuth(await prisma.appConnection.findUniqueOrThrow({ where: { id } }))!;
    await prisma.appConnection.update({ where: { id }, data: { authConfig: encryptApiKey(JSON.stringify({ ...auth, expiresAt: Math.floor(Date.now() / 1000) + 60 })) } });
    // GitHub down: the token that still works is used, and nothing asks for a new sign-in
    pretendGitHub({ 'POST https://github.com/login/oauth/access_token': { status: 502, body: { message: 'Bad Gateway' } } });
    expect(await gitHubToken(id)).toMatchObject({ status: 'ok', token: 'ghu_first' });
    expect(await readConnection(id, sara)).toMatchObject({ connected: true, reconnectRequired: false });
    pretendGitHub({ 'POST https://github.com/login/oauth/access_token': { status: 400, body: { error: 'invalid_grant' } } });
    expect(await gitHubToken(id)).toMatchObject({ status: 'reconnect' });
    expect(await readConnection(id, sara)).toMatchObject({ connected: false, reconnectRequired: true });
  });

  it('a 401 for an old token never clears a newer sign-in saved meanwhile', async () => {
    await makeApp();
    const id = await signedIn();
    await gitHubTokenRefused(id, 'ghu_from_before');
    expect(await readConnection(id, sara)).toMatchObject({ connected: true, reconnectRequired: false });
    await gitHubTokenRefused(id, 'ghu_first');
    expect(await readConnection(id, sara)).toMatchObject({ connected: false, reconnectRequired: true });
  });

  it('shows where it works, and where it waits for an owner’s OK', async () => {
    await makeApp();
    const id = await signedIn();
    pretendGitHub({
      'GET https://api.github.com/user/installations': {
        body: {
          installations: [
            { id: 11, account: { login: 'sara-gh', type: 'User' }, repository_selection: 'all' },
            { id: 12, account: { login: 'BAWES-Universe', type: 'Organization' }, repository_selection: 'selected' },
          ],
        },
      },
      'GET https://api.github.com/user/installations/12/repositories': { body: { total_count: 3 } },
      'GET https://api.github.com/app/installation-requests': (init) => {
        // Asked as the app itself, with its own short token
        expect(String((init.headers as Record<string, string>).Authorization)).toMatch(/^Bearer ey/);
        return { body: [{ account: { login: 'acme', type: 'Organization' }, requester: { id: 501 } }, { account: { login: 'other', type: 'Organization' }, requester: { id: 999 } }] };
      },
    });
    mockUser.current = { id: sara };
    const answer = await (await readApp(request(`/api/me/apps/${id}`), params({ connectionId: id }))).json();
    expect(answer.github).toEqual({
      login: 'sara-gh',
      ownKey: false,
      known: true,
      places: [
        { account: 'sara-gh', type: 'User', repos: 'all', manageUrl: 'https://github.com/settings/installations/11' },
        { account: 'BAWES-Universe', type: 'Organization', repos: 3, manageUrl: 'https://github.com/organizations/BAWES-Universe/settings/installations/12' },
      ],
      waiting: [{ account: 'acme', type: 'Organization' }],
      addPlaceUrl: 'https://github.com/apps/bawes-universe/installations/select_target',
      installUrl: 'https://github.com/apps/bawes-universe/installations/new',
      ownKeyPage: 'https://github.com/settings/tokens/new?scopes=repo,workflow,read:org&description=Universe',
      repoKeys: [],
    });
  });

  it('the permission card (7 Dec 2026): where a repository stands, a key for just that repository, its Remove, and Disconnect takes it too', async () => {
    await makeApp();
    const id = await signedIn();
    mockUser.current = { id: sara };
    const github = {
      'GET https://api.github.com/users/acme': { body: { id: 31, login: 'acme', type: 'Organization' } },
      'GET https://api.github.com/repos/acme/tools/installation': { status: 404, body: { message: 'Not Found' } },
      'GET https://api.github.com/orgs/acme/installation': { status: 404, body: { message: 'Not Found' } },
      'GET https://api.github.com/app/installation-requests': { body: [] },
      'GET https://api.github.com/user/installations': { body: { installations: [] } },
      'GET https://api.github.com/user': (init: RequestInit) =>
        (init.headers as Record<string, string>).Authorization === 'Bearer github_pat_tools' ? { body: { login: 'sara-gh' } } : { body: { login: 'sara-gh', id: 501 } },
      'GET https://api.github.com/repos/acme/tools': (init: RequestInit) =>
        (init.headers as Record<string, string>).Authorization === 'Bearer github_pat_tools' ? { body: { full_name: 'acme/tools', permissions: { push: true } } } : { status: 404, body: {} },
    };
    pretendGitHub(github);
    const look = await lookAtAccess(request('/api/me/apps/github/access?repo=acme/tools'));
    expect(look.status).toBe(200);
    expect(await look.json()).toMatchObject({ state: 'not_let_in', repo: 'acme/tools', account: 'acme', letInUrl: 'https://github.com/apps/bawes-universe/installations/new/permissions?target_id=31', hasKey: false });
    expect((await lookAtAccess(request('/api/me/apps/github/access?repo=not-one'))).status).toBe(404);
    // A classic key, which reaches everything its account can, is never kept for one repository
    const classic = await saveRepoKey(request('/api/me/apps/github/repo-key', { method: 'POST', body: { repo: 'acme/tools', key: 'ghp_classic_key_123' } }));
    expect(classic.status).toBe(400);
    expect((await classic.json()).code).toBe('not_one_repo_key');
    // A key that does not reach the repository is not kept
    expect((await saveRepoKey(request('/api/me/apps/github/repo-key', { method: 'POST', body: { repo: 'acme/tools', key: 'github_pat_other' } }))).status).toBe(400);
    const saved = await saveRepoKey(request('/api/me/apps/github/repo-key', { method: 'POST', body: { repo: 'acme/tools', key: 'github_pat_tools' } }));
    expect(saved.status).toBe(200);
    // Answers the repository only: never who the pasted key belongs to
    expect(await saved.json()).toEqual({ repo: 'acme/tools' });
    const row = await prisma.gitHubRepoKey.findFirstOrThrow({ where: { connectionId: id } });
    expect(row.keyCipher).not.toContain('github_pat_tools');
    expect(decryptApiKey(row.keyCipher)).toBe('github_pat_tools');
    const keyLook = await (await lookAtAccess(request('/api/me/apps/github/access?repo=acme/tools'))).json();
    expect(keyLook).toMatchObject({ state: 'key', hasKey: true, keyId: expect.stringMatching(/^[a-f0-9]{24}$/) });
    // Remove from a card that showed another key (one saved since in another tab) keeps the saved one
    const stale = await dropRepoKey(request('/api/me/apps/github/repo-key', { method: 'DELETE', body: { repo: 'acme/tools', keyId: 'a'.repeat(24) } }));
    expect(stale.status).toBe(409);
    expect((await stale.json()).code).toBe('key_changed');
    expect(await prisma.gitHubRepoKey.count({ where: { connectionId: id } })).toBe(1);
    // The GitHub page lists it (never the key)
    pretendGitHub({ ...github, 'GET https://api.github.com/user/installations': { body: { installations: [] } } });
    const page = await (await readApp(request(`/api/me/apps/${id}`), params({ connectionId: id }))).json();
    expect(page.github.repoKeys).toEqual([{ repo: 'acme/tools', login: 'sara-gh', savedAt: expect.any(String) }]);
    expect(JSON.stringify(page)).not.toContain('github_pat_tools');
    // Someone else has no GitHub here: nothing to look at, nothing to save
    const omar = (await prisma.user.create({ data: { uuid: `omar-${tag}`, email: `omar-${tag}@example.test`, name: 'Omar' } })).id;
    mockUser.current = { id: omar };
    expect((await lookAtAccess(request('/api/me/apps/github/access?repo=acme/tools'))).status).toBe(404);
    expect((await saveRepoKey(request('/api/me/apps/github/repo-key', { method: 'POST', body: { repo: 'acme/tools', key: 'github_pat_tools' } }))).status).toBe(404);
    mockUser.current = { id: sara };
    // Remove, then save again and Disconnect: the key goes with the connection
    expect((await dropRepoKey(request('/api/me/apps/github/repo-key', { method: 'DELETE', body: { repo: 'ACME/tools' } }))).status).toBe(200);
    expect(await prisma.gitHubRepoKey.count({ where: { connectionId: id } })).toBe(0);
    pretendGitHub(github);
    // The second save really is saved (a Disconnect that finds no key proves nothing), and is the only key kept
    const again = await saveRepoKey(request('/api/me/apps/github/repo-key', { method: 'POST', body: { repo: 'acme/tools', key: 'github_pat_tools' } }));
    expect(again.status).toBe(200);
    expect(await prisma.gitHubRepoKey.count({ where: { connectionId: id } })).toBe(1);
    pretendGitHub({ 'DELETE https://api.github.com/applications/Iv1.client/grant': { status: 204 } });
    expect((await disconnectApp(request(`/api/me/apps/${id}`, { method: 'DELETE' }), params({ connectionId: id }))).status).toBe(204);
    expect(await prisma.gitHubRepoKey.count({ where: { connectionId: id } })).toBe(0);
  });

  it('keeps at most the cap of keys for one repository each, also when two are saved at the same moment', async () => {
    await makeApp();
    const id = await signedIn();
    await prisma.gitHubRepoKey.createMany({
      data: Array.from({ length: MAX_REPO_KEYS - 1 }, (_, i) => ({ connectionId: id, repo: `acme/r${i}`, keyCipher: encryptApiKey('github_pat_x'), login: 'sara-gh' })),
    });
    const github = (async (url: string) => {
      const path = new URL(url).pathname;
      if (path === '/user') return new Response(JSON.stringify({ login: 'sara-gh' }), { status: 200 });
      const name = path.split('/').pop();
      return new Response(JSON.stringify({ full_name: `acme/${name}`, permissions: { push: true } }), { status: 200 });
    }) as unknown as typeof fetch;
    const both = await Promise.all([saveOneRepoKey(id, 'acme/new-a', 'github_pat_a', github), saveOneRepoKey(id, 'acme/new-b', 'github_pat_b', github)]);
    expect(both.map((one) => one.status).sort()).toEqual(['saved', 'too_many']);
    expect(await prisma.gitHubRepoKey.count({ where: { connectionId: id } })).toBe(MAX_REPO_KEYS);
    // Replacing a key already kept still works at the cap
    expect((await saveOneRepoKey(id, 'acme/r0', 'github_pat_new', github)).status).toBe('saved');
  });

  it('takes a key of the person’s own after GitHub accepts it, uses it as it is, and switches back', async () => {
    await makeApp();
    mockUser.current = { id: sara };
    pretendGitHub({ 'GET https://api.github.com/user': (init) => ((init.headers as Record<string, string>).Authorization === 'Bearer ghp_good_key_123' ? { body: { login: 'sara-gh', id: 501 } } : { status: 401, body: { message: 'Bad credentials' } }) });
    expect((await saveKey(request('/api/me/apps/github/key', { method: 'POST', body: { key: 'ghp_wrong_key_000' } }))).status).toBe(400);
    const saved = await saveKey(request('/api/me/apps/github/key', { method: 'POST', body: { key: 'ghp_good_key_123' } }));
    expect(saved.status).toBe(200);
    const { id, login } = await saved.json();
    expect(login).toBe('sara-gh');
    expect(await gitHubToken(id)).toMatchObject({ status: 'ok', token: 'ghp_good_key_123' });
    expect(await readConnection(id, sara)).toMatchObject({ connected: true });
    // A sign-in started before the key was saved can no longer finish over it
    await prisma.appConnection.update({ where: { id }, data: { signInNonce: 'a-sign-in-started-earlier' } });
    expect((await saveKey(request('/api/me/apps/github/key', { method: 'POST', body: { key: 'ghp_good_key_123' } }))).status).toBe(200);
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id } })).signInNonce).toBeNull();
    await dropKey(request('/api/me/apps/github/key', { method: 'DELETE' }));
    expect(await readConnection(id, sara)).toMatchObject({ connected: false });
  });

  it('switching back while the GitHub app is not set up answers 404 and leaves the key as it is, since saving it again would answer 404 too', async () => {
    await makeApp();
    mockUser.current = { id: sara };
    pretendGitHub({ 'GET https://api.github.com/user': { body: { login: 'sara-gh', id: 501 } } });
    const saved = await saveKey(request('/api/me/apps/github/key', { method: 'POST', body: { key: 'ghp_good_key_123' } }));
    expect(saved.status).toBe(200);
    const { id } = await saved.json();
    // The app is taken away (or not made yet on this server)
    await prisma.appSetting.deleteMany({ where: { key: 'github-app' } });
    forgetGitHubApp();
    expect((await dropKey(request('/api/me/apps/github/key', { method: 'DELETE' }))).status).toBe(404);
    expect(await prisma.appConnection.count({ where: { ownerId: sara, catalogKey: '@github' } })).toBe(1);
    expect(await gitHubToken(id)).toMatchObject({ status: 'ok', token: 'ghp_good_key_123' });
    // With the app back, switching back works as before
    await makeApp();
    expect((await dropKey(request('/api/me/apps/github/key', { method: 'DELETE' }))).status).toBe(200);
    expect(await readConnection(id, sara)).toMatchObject({ connected: false });
  });

  it('switching back with no GitHub connection answers 404 and never makes one', async () => {
    await makeApp();
    mockUser.current = { id: sara };
    expect((await dropKey(request('/api/me/apps/github/key', { method: 'DELETE' }))).status).toBe(404);
    expect(await prisma.appConnection.count({ where: { ownerId: sara, catalogKey: '@github' } })).toBe(0);
  });

  it('never saves a key beside a sign-in that still holds the connection: it says it could not, and the key is not written', async () => {
    await makeApp();
    mockUser.current = { id: sara };
    pretendGitHub({ 'GET https://api.github.com/user': { body: { login: 'sara-gh', id: 501 } } });
    const first = await saveKey(request('/api/me/apps/github/key', { method: 'POST', body: { key: 'ghp_good_key_123' } }));
    const { id } = await first.json();
    const before = (await prisma.appConnection.findUniqueOrThrow({ where: { id } })).authConfig;
    // A sign-in callback is waiting on GitHub and holds the lease for as long as a lease lasts
    await prisma.appConnection.update({ where: { id }, data: { refreshLeaseUntil: new Date(Date.now() + 3_600_000) } });
    const realNow = Date.now.bind(Date);
    let calls = 0;
    // The wait for the lease is as long as a lease: time moves on past it at once
    const now = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + (++calls > 4 ? 120_000 : 0));
    let blocked;
    try {
      blocked = await saveKey(request('/api/me/apps/github/key', { method: 'POST', body: { key: 'ghp_other_key_456' } }));
    } finally {
      now.mockRestore();
    }
    expect(blocked.status).toBe(502);
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id } })).authConfig).toBe(before);
  });

  it('Disconnect takes the sign-in back at GitHub with the app’s own secret', async () => {
    await makeApp();
    const id = await signedIn();
    const calls = pretendGitHub({ 'DELETE https://api.github.com/applications/Iv1.client/grant': { status: 204 } });
    mockUser.current = { id: sara };
    expect((await disconnectApp(request(`/api/me/apps/${id}`, { method: 'DELETE' }), params({ connectionId: id }))).status).toBe(204);
    expect(calls).toHaveLength(1);
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from('Iv1.client:app-secret').toString('base64')}`);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ access_token: 'ghu_first' });
    expect(await prisma.appConnection.count({ where: { id } })).toBe(0);
  });

  it('has no git pass any more: nothing issues one, and the relay refuses one made earlier, even for a Brick that may use GitHub', async () => {
    await makeApp();
    const id = await signedIn();
    await grantToBrick(sara, id, saraBrick);
    // The route that gave a pass is gone
    expect(existsSync(join(process.cwd(), 'app', 'api', 'bots', '[id]', 'git-pass', 'route.ts'))).toBe(false);
    // A pass of the old kind, made with Orbit's own key for a Brick that has the grant and is the owner's: still turned away
    const old = (exp: number) => `Basic ${Buffer.from(`brick:${encryptApiKey(JSON.stringify({ kind: 'git-pass', botId: saraBrick, connectionId: id, ownerId: sara, exp }))}`).toString('base64')}`;
    const calls = pretendGitHub({ 'GET https://github.com/acme/tools.git/info/refs': { body: 'refs' } });
    for (const service of ['git-upload-pack', 'git-receive-pack']) {
      const refs = await gitGet(request(`/api/git/acme/tools.git/info/refs?service=${service}`, { headers: { authorization: old(Math.floor(Date.now() / 1000) + 900) } }), params({ path: ['acme', 'tools.git', 'info', 'refs'] }));
      expect(refs.status).toBe(401);
    }
    expect((await gitGet(request('/api/git/acme/tools.git/info/refs?service=git-upload-pack'), params({ path: ['acme', 'tools.git', 'info', 'refs'] }))).status).toBe(401);
    expect(calls).toHaveLength(0);
    expect(await checkGitKey(old(Math.floor(Date.now() / 1000) + 900))).toBeNull();
  });

  it('takes webhooks only with GitHub’s signature', async () => {
    await makeApp();
    const body = '{"action":"created"}';
    const signature = `sha256=${crypto.createHmac('sha256', 'hook-secret').update(body).digest('hex')}`;
    expect((await webhook(request('/api/github/webhook', { method: 'POST', raw: body, headers: { 'x-hub-signature-256': signature } }))).status).toBe(204);
    expect((await webhook(request('/api/github/webhook', { method: 'POST', raw: body, headers: { 'x-hub-signature-256': 'sha256=00' } }))).status).toBe(401);
  });

  it('never stores the app’s secrets in the clear', async () => {
    await makeApp();
    const row = await prisma.appSetting.findUniqueOrThrow({ where: { key: 'github-app' } });
    const text = JSON.stringify(row.value);
    expect(text).not.toContain('app-secret');
    expect(text).not.toContain('PRIVATE KEY');
    expect(JSON.parse(decryptApiKey((row.value as { secrets: string }).secrets))).toMatchObject({ clientSecret: 'app-secret' });
  });
});

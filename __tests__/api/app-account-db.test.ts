/**
 * The account an App is signed in to (lib/app-account.ts), against a real database, a FAKE ready-made adapter and a fake network.
 * Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const mockUser: { current: { id: string; email?: string | null; isGuest?: boolean } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
jest.mock('@/lib/mcp/outbound-guard', () => ({ ...jest.requireActual('@/lib/mcp/outbound-guard'), checkOutboundUrl: jest.fn(async () => ({ allowed: true })) }));

import { prisma } from '@/lib/db';
import { setAdapterForTests, type ReadyMadeAdapter, type UseResult } from '@/lib/app-adapter';
import { forgetOverrides } from '@/lib/app-adapter/settings';
import { forgetProviderRows } from '@/lib/provider-apps/resolve';
import { connectReadyMade } from '@/lib/app-adapter/ready-made';
import { checkAppUse, disconnect, effectiveServer, grantToBrick, listConnections, readConnection } from '@/lib/app-connections';
import { accountsRead, setAccountFetchForTests } from '@/lib/app-account';
import { dropOwnKey } from '@/lib/github/connection';
import { GET as myApps } from '@/app/api/me/apps/route';
import { GET as brickServers } from '@/app/api/bots/[id]/mcp-servers/route';
import { GET as signInReturn } from '@/app/api/oauth/mcp-callback/route';
import { createBrick } from '@/lib/brick-create';
import { encryptApiKey } from '@/lib/encryption';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const ADDRESS = `sara.${tag}@noor.co`;
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });
const request = (path: string) => new NextRequest(`http://localhost${path}`);

let sara = '';
let omar = '';
let saraBrick = '';
const keyBefore = process.env.ENCRYPTION_KEY;
const baseBefore = process.env.ADMIN_API_URL;
const fetchBefore = global.fetch;

const profile = (data: unknown): UseResult => ({ ok: true, data, error: null, providerCallId: 'log_1' });
const fake = (answer: unknown = { emailAddress: ADDRESS }) =>
  ({
    startConnect: jest.fn(async () => ({ redirectUrl: 'https://connect.example/sign-in', providerAccountId: `ca_new_${tag}`, expiresAt: null })),
    connectionStatus: jest.fn(async (): Promise<'active' | 'pending' | 'failed'> => 'active'),
    appLink: jest.fn(async () => ({ url: `https://mcp.example/${tag}/mcp` })),
    callLink: jest.fn(),
    use: jest.fn(),
    whoIs: jest.fn<Promise<UseResult>, Parameters<NonNullable<ReadyMadeAdapter['whoIs']>>>(async () => profile(answer)),
  }) satisfies ReadyMadeAdapter;

const ready = (extra: Record<string, unknown> = {}) =>
  prisma.appConnection.create({
    data: { ownerId: sara, name: 'Gmail', serverUrl: 'https://mcp.example/x/mcp', source: 'ready_made', providerToolkit: 'gmail', providerAccountId: `ca_${tag}`, providerConfirmedAt: new Date(), connectKind: 'signIn', ...extra },
  });
const row = (id: string) => prisma.appConnection.findUniqueOrThrow({ where: { id } });
const shownTo = async (personId: string) => (await listConnections(personId)).map((app) => app.account);

run('the account an App is signed in to', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
    process.env.ADMIN_API_URL = 'https://orbit.example';
    const person = (name: string) => prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
    sara = (await person('sara')).id;
    omar = (await person('omar')).id;
    saraBrick = (await createBrick({ ownerId: sara, name: 'Brick' })).id;
    for (const key of ['gmail', 'googlesheets']) await prisma.providerApp.upsert({ where: { key }, update: {}, create: { key, name: key, nameKey: key, slugKey: key, connect: 'signIn', groups: ['email-chat'], providerOrder: 1 } });
  });
  afterEach(async () => {
    await accountsRead();
    setAdapterForTests(undefined);
    setAccountFetchForTests(null);
    global.fetch = fetchBefore;
    mockUser.current = null;
    forgetOverrides();
    forgetProviderRows();
    jest.restoreAllMocks();
    await prisma.appConnection.deleteMany({ where: { ownerId: { in: [sara, omar] } } });
  });
  afterAll(async () => {
    if (keyBefore === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = keyBefore;
    if (baseBefore === undefined) delete process.env.ADMIN_API_URL;
    else process.env.ADMIN_API_URL = baseBefore;
    await prisma.providerApp.deleteMany({ where: { key: { in: ['gmail', 'googlesheets'] } } });
    await prisma.user.deleteMany({ where: { id: { in: [sara, omar] } } });
    await prisma.$disconnect();
  });

  it('reads it for a connection made before, in the background, with the account named and nothing counted', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    const connection = await ready();
    // The read that starts it answers without it: nothing waits
    expect(await shownTo(sara)).toEqual([undefined]);
    await accountsRead();
    expect(await shownTo(sara)).toEqual([ADDRESS]);
    expect((await readConnection(connection.id, sara))?.account).toBe(ADDRESS);
    expect(adapter.whoIs).toHaveBeenCalledTimes(1);
    expect(adapter.whoIs).toHaveBeenCalledWith(expect.objectContaining({ person: sara, tool: 'GMAIL_GET_PROFILE', arguments: { user_id: 'me' }, providerAccountId: `ca_${tag}` }));
    expect(await prisma.meterEvent.count({ where: { personId: sara } })).toBe(0);
  });

  it('reads it at the next use of a Brick', async () => {
    const adapter = fake({ response_data: { emailAddress: ADDRESS } });
    setAdapterForTests(adapter);
    const connection = await ready();
    const grant = await grantToBrick(sara, connection.id, saraBrick);
    await accountsRead();
    await prisma.appConnection.update({ where: { id: connection.id }, data: { accountAddress: null, accountCheckedAt: null } });
    const verdict = await checkAppUse(saraBrick, grant!.id, { requesterKey: `sara-${tag}`, callId: `c-${tag}` });
    expect(verdict?.allowed).toBe(true);
    // The verdict the bot server gets never carries it
    expect(JSON.stringify(verdict)).not.toContain(ADDRESS);
    await accountsRead();
    expect((await row(connection.id)).accountAddress).toBe(ADDRESS);
    expect(JSON.stringify(await checkAppUse(saraBrick, grant!.id, { requesterKey: `sara-${tag}`, callId: `d-${tag}` }))).not.toContain(ADDRESS);
  });

  it('never delays or fails the list, or a connect, when the App does not answer', async () => {
    const adapter = fake();
    let answer: (value: UseResult) => void = () => undefined;
    adapter.whoIs.mockImplementation(() => new Promise<UseResult>((resolve) => (answer = resolve)));
    setAdapterForTests(adapter);
    const connection = await ready();
    // Both finish while the App has not answered
    expect((await listConnections(sara)).map((app) => app.id)).toEqual([connection.id]);
    expect(await connectReadyMade(sara, 'gmail', 'https://play.example/back')).toMatchObject({ id: connection.id });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(adapter.whoIs).toHaveBeenCalledTimes(1);
    answer(profile({}));
  });

  it('keeps the App’s name after a failure, without asking again for a day and without writing what was read', async () => {
    const written = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const adapter = fake();
    adapter.whoIs.mockRejectedValueOnce(new Error(`provider said no about ${ADDRESS}`));
    setAdapterForTests(adapter);
    const connection = await ready();
    for (let i = 0; i < 3; i += 1) {
      await listConnections(sara);
      await accountsRead();
    }
    expect(adapter.whoIs).toHaveBeenCalledTimes(1);
    expect((await row(connection.id)).accountAddress).toBeNull();
    expect(JSON.stringify(written.mock.calls)).not.toContain(ADDRESS);
    await prisma.appConnection.update({ where: { id: connection.id }, data: { accountCheckedAt: new Date(Date.now() - 25 * 3600 * 1000) } });
    await listConnections(sara);
    await accountsRead();
    expect(await shownTo(sara)).toEqual([ADDRESS]);
  });

  it('asks once when the App answers with no address, and never guesses one from the rest of the answer', async () => {
    const adapter = fake({ messagesTotal: 3, historyId: 'sara@noor.co is not an address field', emailAddress: 'not an address' });
    setAdapterForTests(adapter);
    const connection = await ready();
    await listConnections(sara);
    await accountsRead();
    expect((await row(connection.id)).accountAddress).toBe('');
    await prisma.appConnection.update({ where: { id: connection.id }, data: { accountCheckedAt: new Date(0) } });
    expect(await shownTo(sara)).toEqual([undefined]);
    await accountsRead();
    expect(adapter.whoIs).toHaveBeenCalledTimes(1);
  });

  it('asks nothing of an App that cannot say, one not signed in yet, or a universe’s own App', async () => {
    const adapter = fake();
    adapter.connectionStatus.mockResolvedValue('pending');
    setAdapterForTests(adapter);
    await ready({ providerToolkit: 'googlesheets', name: 'Google Sheets' });
    await ready({ providerConfirmedAt: null });
    await prisma.appConnection.create({ data: { ownerId: sara, name: 'Link', serverUrl: 'https://link.example/mcp', authType: 'bearer', authConfig: encryptApiKey('t') } });
    await listConnections(sara);
    await accountsRead();
    expect(adapter.whoIs).not.toHaveBeenCalled();
    expect(await shownTo(sara)).toEqual([undefined, undefined, undefined]);
  });

  it('is shown only to its owner: not to anyone else, and never to a Brick', async () => {
    setAdapterForTests(fake());
    const connection = await ready();
    await grantToBrick(sara, connection.id, saraBrick);
    await listConnections(sara);
    await accountsRead();
    mockUser.current = { id: omar, email: `omar-${tag}@example.test` };
    expect(await (await myApps(request('/api/me/apps'))).text()).not.toContain(ADDRESS);
    expect(await readConnection(connection.id, omar)).toBeNull();
    mockUser.current = { id: sara, email: `sara-${tag}@example.test` };
    expect(await (await myApps(request('/api/me/apps'))).text()).toContain(ADDRESS);
    expect(await (await brickServers(request(`/api/bots/${saraBrick}/mcp-servers`), params({ id: saraBrick }))).text()).not.toContain(ADDRESS);
    const grant = await prisma.botMcpServer.findFirstOrThrow({ where: { botId: saraBrick }, include: { connection: true } });
    expect(JSON.stringify(effectiveServer(grant))).not.toContain(ADDRESS);
  });

  it('is dropped when another sign-in replaces the connection’s, also while the App is being asked', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    const connection = await ready();
    await listConnections(sara);
    await accountsRead();
    // Lost and connected again: a new account at the provider, not yet signed in
    await prisma.appConnection.update({ where: { id: connection.id }, data: { signInLostAt: new Date() } });
    adapter.connectionStatus.mockResolvedValue('pending');
    await connectReadyMade(sara, 'gmail', 'https://play.example/back');
    expect(await row(connection.id)).toMatchObject({ providerAccountId: `ca_new_${tag}`, accountAddress: null, accountCheckedAt: null });

    // An answer about the old account arrives after the new sign-in replaced it
    let answer: (value: UseResult) => void = () => undefined;
    adapter.whoIs.mockImplementation(() => new Promise<UseResult>((resolve) => (answer = resolve)));
    await prisma.appConnection.update({ where: { id: connection.id }, data: { providerConfirmedAt: new Date() } });
    await listConnections(sara);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await prisma.appConnection.update({ where: { id: connection.id }, data: { providerAccountId: `ca_other_${tag}`, accountCheckedAt: null } });
    answer(profile({ emailAddress: ADDRESS }));
    await accountsRead();
    expect((await row(connection.id)).accountAddress).toBeNull();
  });

  it('goes with the connection when the App is disconnected, and with the person', async () => {
    setAdapterForTests(fake());
    const connection = await ready();
    await listConnections(sara);
    await accountsRead();
    await disconnect(sara, connection.id);
    expect(await prisma.appConnection.count({ where: { accountAddress: ADDRESS } })).toBe(0);
    const gone = await prisma.user.create({ data: { uuid: `gone-${tag}`, email: `gone-${tag}@example.test`, name: 'gone' } });
    await ready({ ownerId: gone.id, accountAddress: ADDRESS });
    await prisma.user.delete({ where: { id: gone.id } });
    expect(await prisma.appConnection.count({ where: { accountAddress: ADDRESS } })).toBe(0);
  });

  const github = (auth: Record<string, unknown>) =>
    prisma.appConnection.create({ data: { ownerId: sara, name: 'GitHub', serverUrl: 'https://api.github.com', authType: 'oauth', source: 'github', catalogKey: '@github', authConfig: encryptApiKey(JSON.stringify({ provider: 'github', ...auth })) } });

  it('names a GitHub connection from its own sign-in at once, and not when a repository uses another account’s key', async () => {
    const connection = await github({ accessToken: 't', login: 'sara-gh' });
    expect(await shownTo(sara)).toEqual(['sara-gh']);
    await accountsRead();
    // Kept too, so the person's data download has it
    expect((await row(connection.id)).accountAddress).toBe('sara-gh');
    const key = await prisma.gitHubRepoKey.create({ data: { connectionId: connection.id, repo: 'noor/site', keyCipher: encryptApiKey('k'), login: 'Sara-GH' } });
    expect(await shownTo(sara)).toEqual(['sara-gh']);
    for (const login of ['noor-bot', null]) {
      await prisma.gitHubRepoKey.update({ where: { id: key.id }, data: { login } });
      expect(await shownTo(sara)).toEqual([undefined]);
      expect((await readConnection(connection.id, sara))?.account).toBeUndefined();
    }
  });

  it('forgets a GitHub account when the person’s own key is dropped', async () => {
    const connection = await github({ accessToken: 'k', login: 'sara-gh', ownKey: true });
    await listConnections(sara);
    await accountsRead();
    expect(await dropOwnKey(connection.id)).toBe(true);
    expect((await row(connection.id)).accountAddress).toBeNull();
    expect(await shownTo(sara)).toEqual([undefined]);
  });

  const TOKEN_URL = 'https://id.example/realms/noor/protocol/openid-connect/token';
  const oauth = (scopes: string, extra: Record<string, unknown> = {}) =>
    prisma.appConnection.create({
      data: { ownerId: sara, name: 'Notes', serverUrl: 'https://notes.example/mcp', authType: 'oauth', authConfig: encryptApiKey(JSON.stringify({ clientId: 'c', authorizeUrl: 'https://id.example/auth', tokenUrl: TOKEN_URL, scopes, accessToken: 'at-1', ...extra })) },
    });
  const network = (info: Record<string, unknown>, metadata: Record<string, unknown> = { token_endpoint: TOKEN_URL, userinfo_endpoint: 'https://id.example/realms/noor/userinfo' }) =>
    jest.fn<Promise<Response>, [string, { headers: Record<string, string> }]>(async (url) => {
      if (url === 'https://id.example/realms/noor/.well-known/openid-configuration') return new Response(JSON.stringify(metadata), { status: 200 });
      if (url === 'https://id.example/realms/noor/userinfo') return new Response(JSON.stringify(info), { status: 200 });
      return new Response('', { status: 404 });
    });

  it('asks a signed-in link’s own identity server, only when the sign-in already allows it', async () => {
    const fetched = network({ sub: '1', email: ADDRESS, preferred_username: 'sara' });
    setAccountFetchForTests(fetched);
    await oauth('notes.read');
    await oauth('openid notes.read');
    await listConnections(sara);
    await accountsRead();
    expect(fetched).not.toHaveBeenCalled();
    await oauth('openid email notes.read');
    await listConnections(sara);
    await accountsRead();
    expect((await shownTo(sara))[2]).toBe(ADDRESS);
    // The token goes to the identity endpoint only, never to where the server's description is read
    for (const [url, init] of fetched.mock.calls) expect(!!init.headers.authorization).toBe(url.endsWith('/userinfo'));
  });

  it('takes the handle when the address was never checked, and nothing when the description is another server’s', async () => {
    setAccountFetchForTests(network({ sub: '1', email: ADDRESS, email_verified: false, preferred_username: 'sara.n' }));
    const unchecked = await oauth('openid profile');
    await listConnections(sara);
    await accountsRead();
    expect((await row(unchecked.id)).accountAddress).toBe('sara.n');

    const fetched = network({ sub: '1', email: ADDRESS }, { token_endpoint: 'https://elsewhere.example/token', userinfo_endpoint: 'https://id.example/realms/noor/userinfo' });
    setAccountFetchForTests(fetched);
    const other = await oauth('openid email');
    await listConnections(sara);
    await accountsRead();
    expect((await row(other.id)).accountAddress).toBe('');
    expect(fetched.mock.calls.some(([url]) => url.endsWith('/userinfo'))).toBe(false);
  });

  it('clears the old account in the write that saves a new sign-in, then reads the new one', async () => {
    const connection = await oauth('openid email', { clientSecret: 's' });
    await prisma.appConnection.update({ where: { id: connection.id }, data: { accountAddress: `old-${tag}@noor.co`, signInNonce: 'n1', signInGeneration: 1, connectedById: sara } });
    setAccountFetchForTests(network({ sub: '2', email: ADDRESS }));
    global.fetch = jest.fn(async () => new Response(JSON.stringify({ access_token: 'at-2', expires_in: 3600 }), { status: 200 })) as unknown as typeof fetch;
    const state = encryptApiKey(JSON.stringify({ botId: '', serverId: connection.id, connectionId: connection.id, personId: sara, nonce: 'n1', generation: 1, resource: connection.serverUrl, redirectUrl: 'https://play.example/x' }));
    const back = await signInReturn(request(`/api/oauth/mcp-callback?code=abc&state=${encodeURIComponent(state)}`));
    expect([back.status, back.headers.get('location') ?? (await back.text())].join(' ')).toContain('oauth=success');
    await accountsRead();
    expect((await row(connection.id)).accountAddress).toBe(ADDRESS);
  });
});

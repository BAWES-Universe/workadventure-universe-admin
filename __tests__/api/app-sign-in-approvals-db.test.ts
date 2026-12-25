/**
 * A new sign-in ends every approval asked before it (lib/bot-actions.ts `endApprovalsForSignIn`): the card may have named another
 * account. A renewal of the same sign-in ends nothing. Against a real database, with a FAKE ready-made adapter and a fake network.
 * Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@/lib/mcp/outbound-guard', () => ({ ...jest.requireActual('@/lib/mcp/outbound-guard'), checkOutboundUrl: jest.fn(async () => ({ allowed: true })), pinnedFetch: jest.fn((url: string, init: RequestInit) => fetch(url, init)) }));
jest.mock('@/lib/provider-apps/detail', () => ({ providerDetail: jest.fn(async () => ({ keyScheme: 'API_KEY', keyFields: [{ name: 'api_key', required: true }] })) }));
jest.mock('@/lib/app-direct/catalog', () => jest.requireActual('../helpers/example-gateway').catalogWithExample());

import { prisma } from '@/lib/db';
import { claim, createRequest, decide, findGrant, finishAttempt, readRequest } from '@/lib/bot-actions';
import { setAdapterForTests, type ReadyMadeAdapter } from '@/lib/app-adapter';
import { confirmReadyMade } from '@/lib/app-adapter/confirm';
import { connectReadyMade, connectReadyMadeWithKey } from '@/lib/app-adapter/ready-made';
import { openKeyForm, submitKey } from '@/lib/app-direct/connect';
import { grantToBrick } from '@/lib/app-connections';
import { finishGitHubSignIn, gitHubToken, saveOwnKey } from '@/lib/github/connection';
import { saveRepoKey } from '@/lib/github/access';
import { forgetGitHubApp, saveGitHubApp } from '@/lib/github/app';
import { ensureFreshOAuthConfig } from '@/lib/mcp/oauth-refresh';
import { GET as signInReturn } from '@/app/api/oauth/mcp-callback/route';
import { createBrick } from '@/lib/brick-create';
import { encryptApiKey } from '@/lib/encryption';
import crypto from 'node:crypto';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const request = (path: string) => new NextRequest(`http://localhost${path}`);
const PEM = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

let sara = '';
let brick = '';
const keyBefore = process.env.ENCRYPTION_KEY;
const baseBefore = process.env.ADMIN_API_URL;
const fetchBefore = global.fetch;
let asked = 0;

const ask = async (serverId: string) => {
  asked += 1;
  const { action } = await createRequest(brick, {
    proposalKey: `p-${tag}-${asked}`,
    requesterKey: `sara-${tag}`,
    conversationKey: 'dm:!room',
    connectionRef: serverId,
    toolName: 'create_note',
    heading: 'changesThings',
    toolFingerprint: 'fp-1',
    policyRevision: 1,
    arguments: { title: 'Plan', n: asked },
    rememberScope: { fixed: {}, varies: ['title', 'n'] },
  });
  return action;
};

/** A card that waits, one approved and not started, and an "allow more" for this App. */
async function before(serverId: string) {
  const waiting = await ask(serverId);
  const approved = await ask(serverId);
  await decide(brick, approved.id, { actorKey: `sara-${tag}`, revision: approved.revision, decision: 'approve' });
  const remembered = await ask(serverId);
  await decide(brick, remembered.id, { actorKey: `sara-${tag}`, revision: remembered.revision, decision: 'approveAndRemember' });
  return { waiting, approved, remembered };
}

const allowedMore = (serverId: string) =>
  findGrant(brick, { requesterKey: `sara-${tag}`, conversationKey: 'dm:!room', connectionRef: serverId, toolName: 'create_note', heading: 'changesThings', toolFingerprint: 'fp-1', policyRevision: 1, arguments: { title: 'Another', n: 0 } });

async function expectEnded(serverId: string, cards: Awaited<ReturnType<typeof before>>) {
  for (const card of [cards.waiting, cards.approved, cards.remembered]) {
    expect(await readRequest(brick, card.id)).toMatchObject({ status: 'closed', closedReason: 'signed_in_again' });
    expect((await claim(brick, card.id)).claimed).toBe(false);
  }
  expect(await allowedMore(serverId)).toBeNull();
  // Asked again, it is a card of the new sign-in and works
  const again = await ask(serverId);
  expect((await decide(brick, again.id, { actorKey: `sara-${tag}`, revision: again.revision, decision: 'approve' })).outcome).toBe('decided');
  expect((await claim(brick, again.id)).claimed).toBe(true);
}

async function expectKept(serverId: string, cards: Awaited<ReturnType<typeof before>>) {
  expect(await readRequest(brick, cards.waiting.id)).toMatchObject({ status: 'waiting' });
  expect(await readRequest(brick, cards.approved.id)).toMatchObject({ status: 'approved' });
  expect(await allowedMore(serverId)).not.toBeNull();
}

const TOKEN_URL = 'https://id.example/token';
const oauthConfig = (extra: Record<string, unknown> = {}) => encryptApiKey(JSON.stringify({ clientId: 'c', clientSecret: 's', authorizeUrl: 'https://id.example/auth', tokenUrl: TOKEN_URL, accessToken: 'at-1', refreshToken: 'rt-1', ...extra }));
const answers = (body: unknown) => {
  global.fetch = jest.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
};
const grantOn = async (connectionId: string) => (await grantToBrick(sara, connectionId, brick))!.id;

const linkApp = (extra: Record<string, unknown> = {}) =>
  prisma.appConnection.create({ data: { ownerId: sara, name: 'Notes', serverUrl: 'https://notes.example/mcp', authType: 'oauth', authConfig: oauthConfig(extra) } });

const github = (auth: Record<string, unknown>) =>
  prisma.appConnection.create({ data: { ownerId: sara, name: 'GitHub', serverUrl: 'https://api.github.com', authType: 'oauth', source: 'github', catalogKey: '@github', authConfig: encryptApiKey(JSON.stringify({ provider: 'github', ...auth })) } });

const gmail = (extra: Record<string, unknown> = {}) =>
  prisma.appConnection.create({
    data: { ownerId: sara, name: 'Gmail', serverUrl: 'https://mcp.example/x/mcp', source: 'ready_made', providerToolkit: 'gmail', providerAccountId: `ca_${tag}`, providerConfirmedAt: new Date(), connectKind: 'signIn', ...extra },
  });

const fake = () =>
  ({
    startConnect: jest.fn(async () => ({ redirectUrl: 'https://connect.example/sign-in', providerAccountId: `ca_new_${tag}`, expiresAt: null })),
    connectWithKey: jest.fn(async () => ({ providerAccountId: `ca_key_${tag}`, active: true })),
    connectionStatus: jest.fn(async (): Promise<'active' | 'pending' | 'failed'> => 'active'),
    appLink: jest.fn(async () => ({ url: `https://mcp.example/${tag}/mcp` })),
    callLink: jest.fn(),
    use: jest.fn(),
  }) satisfies ReadyMadeAdapter;

run('a new sign-in ends what was approved before it', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
    process.env.ADMIN_API_URL = 'https://orbit.example';
    sara = (await prisma.user.create({ data: { uuid: `sara-${tag}`, email: `sara-${tag}@example.test`, name: 'sara' } })).id;
    brick = (await createBrick({ ownerId: sara, name: 'Brick' })).id;
    await prisma.providerApp.upsert({ where: { key: 'gmail' }, update: {}, create: { key: 'gmail', name: 'gmail', nameKey: 'gmail', slugKey: 'gmail', connect: 'signIn', groups: ['email-chat'], providerOrder: 1 } });
  });
  afterEach(async () => {
    setAdapterForTests(undefined);
    global.fetch = fetchBefore;
    await prisma.botActionGrant.deleteMany({ where: { botId: brick } });
    await prisma.botActionRequest.deleteMany({ where: { botId: brick } });
    await prisma.botMcpServer.deleteMany({ where: { botId: brick } });
    await prisma.appKeyRequest.deleteMany({ where: { ownerId: sara } });
    await prisma.appConnection.deleteMany({ where: { ownerId: sara } });
    await prisma.appSetting.deleteMany({ where: { key: 'github-app' } });
    forgetGitHubApp();
  });
  afterAll(async () => {
    if (keyBefore === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = keyBefore;
    if (baseBefore === undefined) delete process.env.ADMIN_API_URL;
    else process.env.ADMIN_API_URL = baseBefore;
    await prisma.providerApp.deleteMany({ where: { key: 'gmail' } });
    await prisma.user.deleteMany({ where: { id: sara } });
    await prisma.$disconnect();
  });

  it('a link App signed in again from another tab: every card for it is closed, and the next one works', async () => {
    const connection = await linkApp();
    await prisma.appConnection.update({ where: { id: connection.id }, data: { signInNonce: 'n1', signInGeneration: 1 } });
    const grant = await grantOn(connection.id);
    const cards = await before(grant);
    answers({ access_token: 'at-2', expires_in: 3600 });
    const state = encryptApiKey(JSON.stringify({ botId: '', serverId: connection.id, connectionId: connection.id, personId: sara, nonce: 'n1', generation: 1, resource: connection.serverUrl, redirectUrl: 'https://play.example/x' }));
    const back = await signInReturn(request(`/api/oauth/mcp-callback?code=abc&state=${encodeURIComponent(state)}`));
    expect(back.headers.get('location') ?? (await back.text())).toContain('oauth=success');
    await expectEnded(grant, cards);
  });

  it('a Brick’s own signed-in server signed in again: the same', async () => {
    const server = await prisma.botMcpServer.create({ data: { botId: brick, name: 'Own', serverUrl: 'https://own.example/mcp', authType: 'oauth', authConfig: oauthConfig(), signInGeneration: 1 } });
    const cards = await before(server.id);
    answers({ access_token: 'at-2', expires_in: 3600 });
    const state = encryptApiKey(JSON.stringify({ botId: brick, serverId: server.id, personId: sara, generation: 1, resource: server.serverUrl, redirectUrl: 'https://play.example/x' }));
    const back = await signInReturn(request(`/api/oauth/mcp-callback?code=abc&state=${encodeURIComponent(state)}`));
    expect(back.headers.get('location') ?? (await back.text())).toContain('oauth=success');
    await expectEnded(server.id, cards);
  });

  it('a renewed token ends nothing', async () => {
    const connection = await linkApp({ expiresAt: Math.floor(Date.now() / 1000) - 10 });
    const grant = await grantOn(connection.id);
    const cards = await before(grant);
    answers({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 });
    const renewed = await ensureFreshOAuthConfig({ serverId: grant, connectionId: connection.id, authConfig: connection.authConfig, serverUrl: connection.serverUrl });
    expect(renewed.status).toBe('refreshed');
    await expectKept(grant, cards);

    await saveGitHubApp({ id: 77, slug: 'bawes-universe', client_id: 'Iv1.client', client_secret: 'app-secret', webhook_secret: 'h', pem: PEM, html_url: 'https://github.com/apps/bawes-universe' }, null, null);
    await prisma.appConnection.delete({ where: { id: connection.id } });
    await prisma.botActionGrant.deleteMany({ where: { botId: brick } });
    const hub = await github({ accessToken: 'ghu_1', refreshToken: 'ghr_1', expiresAt: Math.floor(Date.now() / 1000) - 10, login: 'sara-gh' });
    const hubGrant = await grantOn(hub.id);
    const hubCards = await before(hubGrant);
    answers({ access_token: 'ghu_2', refresh_token: 'ghr_2', expires_in: 28800 });
    expect(await gitHubToken(hub.id)).toMatchObject({ status: 'ok', token: 'ghu_2' });
    await expectKept(hubGrant, hubCards);
  });

  it('GitHub signed in again, and a key of the person’s own: the cards are closed', async () => {
    await saveGitHubApp({ id: 77, slug: 'bawes-universe', client_id: 'Iv1.client', client_secret: 'app-secret', webhook_secret: 'h', pem: PEM, html_url: 'https://github.com/apps/bawes-universe' }, null, null);
    const hub = await github({ accessToken: 'ghu_1', login: 'sara-gh' });
    await prisma.appConnection.update({ where: { id: hub.id }, data: { signInNonce: 'n1' } });
    const grant = await grantOn(hub.id);
    let cards = await before(grant);
    const github2 = jest.fn(async (url: string) => new Response(JSON.stringify(String(url).includes('access_token') ? { access_token: 'ghu_2' } : String(url).includes('installations') ? { total_count: 1 } : { login: 'other-gh', id: 9 }), { status: 200 })) as unknown as typeof fetch;
    expect(await finishGitHubSignIn({ kind: 'github-sign-in', connectionId: hub.id, personId: sara, nonce: 'n1', codeVerifier: 'v', redirectUrl: '', exp: 0 } as never, 'code', github2)).toMatchObject({ status: 'done' });
    await expectEnded(grant, cards);

    await prisma.botActionGrant.deleteMany({ where: { botId: brick } });
    cards = await before(grant);
    expect(await saveOwnKey(hub.id, 'github_pat_own', github2)).toMatchObject({ status: 'saved' });
    await expectEnded(grant, cards);
  });

  it('a repository key of another account ends the cards; one of the same account does not', async () => {
    const hub = await github({ accessToken: 'ghu_1', login: 'sara-gh' });
    const grant = await grantOn(hub.id);
    const cards = await before(grant);
    const as = (login: string) => jest.fn(async (url: string) => new Response(JSON.stringify(String(url).endsWith('/user') ? { login } : { full_name: 'noor/site', permissions: { push: true } }), { status: 200 })) as unknown as typeof fetch;
    expect(await saveRepoKey(hub.id, 'noor/site', 'github_pat_same', as('Sara-GH'))).toMatchObject({ status: 'saved' });
    await expectKept(grant, cards);
    expect(await saveRepoKey(hub.id, 'noor/site', 'github_pat_bot', as('noor-bot'))).toMatchObject({ status: 'saved' });
    await expectEnded(grant, cards);
  });

  it('a ready-made App signed in again (lost sign-in), and when the provider confirms it', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    const connection = await gmail();
    const grant = await grantOn(connection.id);
    let cards = await before(grant);
    // Tapping Connect on an App that works changes nothing
    await connectReadyMade(sara, 'gmail', 'https://play.example/back');
    await expectKept(grant, cards);
    await prisma.appConnection.update({ where: { id: connection.id }, data: { signInLostAt: new Date() } });
    await connectReadyMade(sara, 'gmail', 'https://play.example/back');
    await expectEnded(grant, cards);

    // A card asked while the sign-in was still open at the provider is older than the sign-in
    await prisma.botActionGrant.deleteMany({ where: { botId: brick } });
    cards = await before(grant);
    expect(await confirmReadyMade(await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } }))).not.toBeNull();
    await expectEnded(grant, cards);
  });

  it('a ready-made App given another key', async () => {
    setAdapterForTests(fake());
    const connection = await gmail({ connectKind: 'key' });
    const grant = await grantOn(connection.id);
    const cards = await before(grant);
    // The key stopped working, and the person gives another one (a key that works is never replaced)
    await prisma.appConnection.update({ where: { id: connection.id }, data: { signInLostAt: new Date() } });
    await prisma.providerApp.update({ where: { key: 'gmail' }, data: { connect: 'key' } });
    try {
      expect(await connectReadyMadeWithKey(sara, 'gmail', { api_key: 'k' })).toMatchObject({ status: 'done' });
    } finally {
      await prisma.providerApp.update({ where: { key: 'gmail' }, data: { connect: 'signIn' } });
    }
    await expectEnded(grant, cards);
  });

  it('a key App given another key: a Pay card asked with the old one does not run with the new one', async () => {
    const deps = { resolve: async () => [{ address: '93.184.216.34', family: 4 }], send: async () => ({ status: 404, redirected: false, body: '{}', truncated: false, contentType: 'application/json' }) };
    const open = async () => (await openKeyForm({ ownerId: sara, service: 'examplepay' })).id;
    const first = await submitKey({ requestId: await open(), ownerId: sara, key: `sk_test_${'a'.repeat(32)}` }, deps);
    const grant = (await prisma.botMcpServer.findFirst({ where: { botId: brick, connectionId: first.id } }))?.id ?? (await grantOn(first.id));
    const cards = await before(grant);
    await submitKey({ requestId: await open(), ownerId: sara, key: `sk_test_${'b'.repeat(32)}` }, deps);
    await expectEnded(grant, cards);
  });

  it('a run already started when the person signs in again is never started a second time', async () => {
    const hub = await github({ accessToken: 'ghu_1', login: 'sara-gh' });
    const grant = await grantOn(hub.id);
    const card = await ask(grant);
    await decide(brick, card.id, { actorKey: `sara-${tag}`, revision: card.revision, decision: 'approve' });
    const started = await claim(brick, card.id);
    if (!started.claimed) throw new Error('not claimed');
    const me = jest.fn(async () => new Response(JSON.stringify({ login: 'other-gh', id: 9 }), { status: 200 })) as unknown as typeof fetch;
    await saveOwnKey(hub.id, 'github_pat_own', me);
    expect(await finishAttempt(brick, card.id, { attemptId: started.attemptId, outcome: 'notSent' })).toMatchObject({ status: 'closed' });
    expect((await claim(brick, card.id)).claimed).toBe(false);
  });
});

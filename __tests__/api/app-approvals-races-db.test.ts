/**
 * The moments around an end of approvals (lib/bot-actions.ts): a tap, a card, a remembered approval or a run that arrives WHILE a new
 * sign-in (or a removal) is being saved, or between a claim and the send. Each race is held open on purpose (a trigger that waits, or a
 * write that is not committed yet), against a real database with a FAKE ready-made adapter and a fake network.
 * Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const mockUser: { current: { id: string } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
jest.mock('@/lib/mcp/outbound-guard', () => ({ ...jest.requireActual('@/lib/mcp/outbound-guard'), checkOutboundUrl: jest.fn(async () => ({ allowed: true })), pinnedFetch: jest.fn((url: string, init: RequestInit) => fetch(url, init)) }));
jest.mock('@/lib/provider-apps/detail', () => ({ providerDetail: jest.fn(async () => ({ keyScheme: 'API_KEY', keyFields: [{ name: 'api_key', required: true }] })) }));
jest.mock('@/lib/app-direct/catalog', () => jest.requireActual('../helpers/example-gateway').catalogWithExample());

import { prisma } from '@/lib/db';
import { claim, createRequest, decide, endAllApprovals, endApprovalsForSignIn, findGrant, finishAttempt, readRequest } from '@/lib/bot-actions';
import { checkAppUse, grantToBrick, removeGrant } from '@/lib/app-connections';
import { confirmReadyMade } from '@/lib/app-adapter/confirm';
import { setAdapterForTests, type ReadyMadeAdapter } from '@/lib/app-adapter';
import { connectReadyMade, linkReadyMade, runReadyMade } from '@/lib/app-adapter/ready-made';
import { forgetProviderRows } from '@/lib/provider-apps/resolve';
import { openKeyForm, submitKey } from '@/lib/app-direct/connect';
import { runKeyApp } from '@/lib/app-direct/use';
import { linkGitHub } from '@/lib/github/link';
import { dropRepoKey, repoKeyRefused, saveRepoKey } from '@/lib/github/access';
import { PATCH } from '@/app/api/bots/[id]/mcp-servers/[serverId]/route';
import { createBrick } from '@/lib/brick-create';
import { deleteBrick } from '@/lib/brick-delete';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const GATE = 727_001;

let sara = '';
let brick = '';
const keyBefore = process.env.ENCRYPTION_KEY;
const fetchBefore = global.fetch;
let asked = 0;

const card = (serverId: string) => {
  asked += 1;
  return {
    proposalKey: `r-${tag}-${asked}`,
    requesterKey: `sara-${tag}`,
    conversationKey: 'dm:!room',
    connectionRef: serverId,
    toolName: 'create_note',
    heading: 'changesThings' as const,
    toolFingerprint: 'fp-1',
    policyRevision: 1,
    arguments: { title: 'Plan', n: asked },
    rememberScope: { fixed: {}, varies: ['title', 'n'] },
  };
};
const ask = async (serverId: string) => (await createRequest(brick, card(serverId))).action;
const tap = (action: { id: string; revision: number }, decision: 'approve' | 'approveAndRemember' = 'approve') =>
  decide(brick, action.id, { actorKey: `sara-${tag}`, revision: action.revision, decision });
const lookup = (serverId: string) => ({ requesterKey: `sara-${tag}`, conversationKey: 'dm:!room', connectionRef: serverId, toolName: 'create_note', heading: 'changesThings' as const, toolFingerprint: 'fp-1', policyRevision: 1, arguments: { title: 'Another', n: 0 } });
const liveGrants = () => prisma.botActionGrant.count({ where: { botId: brick, revokedAt: null } });

const deferred = () => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  return { released, release };
};

/** Waits until some statement of this database is held up by another's lock, or `done` settles first (nothing held it up). */
async function heldUp(done: Promise<unknown>, waiting = 1): Promise<void> {
  let settled = false;
  void done.then(() => (settled = true), () => (settled = true));
  for (let i = 0; i < 100 && !settled; i += 1) {
    const [row] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (row.n >= waiting) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Every insert into `table` waits until `open()`: the write that makes it stays open, holding what it holds. */
async function gate(table: 'bot_action_grants' | 'bot_action_decisions' | 'app_connections', when = 'true', event: 'INSERT' | 'UPDATE' = 'INSERT') {
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_gate() RETURNS trigger AS $$ BEGIN IF ${when} THEN PERFORM pg_advisory_xact_lock(${GATE}); END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
  await prisma.$executeRawUnsafe(`CREATE TRIGGER test_gate_on BEFORE ${event} ON "${table}" FOR EACH ROW EXECUTE FUNCTION test_gate()`);
  const shut = deferred();
  const taken = deferred();
  const holder = prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${GATE}::bigint)`;
      taken.release();
      await shut.released;
    },
    { timeout: 20_000 },
  );
  await taken.released;
  return {
    open: async () => {
      shut.release();
      await holder;
    },
  };
}

/** A new sign-in for the App of `serverId`, ended but not committed until `commit()`. */
async function signingIn(serverId: string) {
  const shut = deferred();
  const ended = deferred();
  const done = prisma.$transaction(
    async (tx) => {
      await endApprovalsForSignIn(tx, { serverId });
      ended.release();
      await shut.released;
    },
    { timeout: 20_000 },
  );
  await ended.released;
  return {
    commit: async () => {
      shut.release();
      await done;
    },
  };
}
const signIn = (serverId: string) => prisma.$transaction((tx) => endApprovalsForSignIn(tx, { serverId }), { timeout: 20_000 });

const own = (extra: Record<string, unknown> = {}) =>
  prisma.botMcpServer.create({ data: { botId: brick, name: 'Own', serverUrl: 'https://own.example/mcp', authType: 'bearer', authConfig: encryptApiKey('token-1'), ...extra } });

const claimedCard = async (serverId: string) => {
  const action = await ask(serverId);
  await tap(action);
  const started = await claim(brick, action.id);
  if (!started.claimed) throw new Error('not claimed');
  return started;
};

const fake = () =>
  ({
    startConnect: jest.fn(),
    connectWithKey: jest.fn(),
    connectionStatus: jest.fn(async (): Promise<'active' | 'pending' | 'failed'> => 'active'),
    appLink: jest.fn(async () => ({ url: `https://mcp.example/${tag}/mcp` })),
    callLink: jest.fn(async () => ({ status: 200, contentType: 'application/json', sessionId: null, body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [] } }) })),
    use: jest.fn(async () => ({ ok: true, data: {}, error: null, providerCallId: null })),
  }) satisfies ReadyMadeAdapter;

run('approvals around the moment they end', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
    sara = (await prisma.user.create({ data: { uuid: `sara-${tag}`, email: `sara-${tag}@example.test`, name: 'sara' } })).id;
    brick = (await createBrick({ ownerId: sara, name: 'Brick' })).id;
    await prisma.providerApp.upsert({ where: { key: 'gmail' }, update: {}, create: { key: 'gmail', name: 'gmail', nameKey: 'gmail', slugKey: 'gmail', connect: 'signIn', groups: ['email-chat'], providerOrder: 1 } });
  });
  afterEach(async () => {
    mockUser.current = null;
    setAdapterForTests(undefined);
    global.fetch = fetchBefore;
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_gate_on ON "bot_action_grants"');
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_gate_on ON "bot_action_decisions"');
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_gate_on ON "app_connections"');
    await prisma.botActionGrant.deleteMany({ where: { botId: brick } });
    await prisma.botActionRequest.deleteMany({ where: { botId: brick } });
    await prisma.botMcpServer.deleteMany({ where: { botId: brick } });
    await prisma.appKeyRequest.deleteMany({ where: { ownerId: sara } });
    await prisma.appConnection.deleteMany({ where: { ownerId: sara } });
  });
  afterAll(async () => {
    await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS test_gate()');
    if (keyBefore === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = keyBefore;
    await prisma.providerApp.deleteMany({ where: { key: 'gmail' } });
    await prisma.user.deleteMany({ where: { id: sara } });
    await prisma.$disconnect();
  });

  describe('"allow more" tapped while the approvals are being ended leaves no live approval', () => {
    const race = async (serverId: string, end: () => Promise<unknown>) => {
      const action = await ask(serverId);
      const held = await gate('bot_action_grants');
      const tapped = tap(action, 'approveAndRemember');
      await heldUp(tapped);
      const ending = end();
      await heldUp(ending, 2);
      await held.open();
      await Promise.all([tapped, ending]);
      expect(await liveGrants()).toBe(0);
      expect(await readRequest(brick, action.id)).toMatchObject({ status: 'closed' });
    };

    it('by a new sign-in', async () => {
      const server = await own();
      await race(server.id, () => signIn(server.id));
    });

    // A Brick of its own each time: the real delete, which also holds the Brick's row, and then a card that no server row holds back
    it.each([
      ['its App', true],
      ['a card that names no server row', false],
    ])('by the Brick being deleted (%s)', async (_name, onServer) => {
      const before = brick;
      brick = (await createBrick({ ownerId: sara, name: `Gone ${onServer}` })).id;
      try {
        const serverId = onServer ? (await own()).id : 'computer';
        await race(serverId, () => deleteBrick(brick, sara));
      } finally {
        await prisma.botActionGrant.deleteMany({ where: { botId: brick } });
        await prisma.botActionRequest.deleteMany({ where: { botId: brick } });
        brick = before;
      }
    });

    it('by the App being taken away from the Brick', async () => {
      const connection = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Notes', serverUrl: 'https://notes.example/mcp' } });
      const grant = (await grantToBrick(sara, connection.id, brick))!;
      await race(grant.id, () => removeGrant(sara, connection.id, brick));
    });
  });

  it('a card asked while a sign-in is being saved is not saved before it: it can only be a card of the new sign-in', async () => {
    const server = await own();
    const writing = await signingIn(server.id);
    let saved = false;
    const asking = ask(server.id).then((action) => {
      saved = true;
      return action;
    });
    await heldUp(asking);
    expect(saved).toBe(false);
    await writing.commit();
    expect(await asking).toMatchObject({ status: 'waiting' });
  });

  it('a remembered approval asked for while a sign-in is being saved is not given', async () => {
    const server = await own();
    await tap(await ask(server.id), 'approveAndRemember');
    expect(await findGrant(brick, lookup(server.id))).not.toBeNull();
    const writing = await signingIn(server.id);
    const found = findGrant(brick, lookup(server.id));
    await heldUp(found);
    await writing.commit();
    expect(await found).toBeNull();
  });

  it('a claim made while a sign-in is being saved gets nothing', async () => {
    const server = await own();
    const action = await ask(server.id);
    await tap(action);
    const writing = await signingIn(server.id);
    const claiming = claim(brick, action.id);
    await heldUp(claiming);
    await writing.commit();
    expect(await claiming).toMatchObject({ claimed: false, action: { status: 'closed', closedReason: 'signed_in_again' } });
  });

  it('a run reported as not sent while a sign-in is being saved does not leave the card approved', async () => {
    const server = await own();
    const started = await claimedCard(server.id);
    const held = await gate('bot_action_decisions', `NEW.event = 'unsent'`);
    const finishing = finishAttempt(brick, started.action.id, { attemptId: started.attemptId, outcome: 'notSent' });
    await heldUp(finishing);
    const signing = signIn(server.id);
    await heldUp(signing, 2);
    await held.open();
    await Promise.all([finishing, signing]);
    expect(await readRequest(brick, started.action.id)).toMatchObject({ status: 'closed', closedReason: 'signed_in_again' });
  });

  const gmail = (extra: Record<string, unknown> = {}) =>
    prisma.appConnection.create({
      data: { ownerId: sara, name: 'Gmail', serverUrl: 'https://mcp.example/x/mcp', source: 'ready_made', providerToolkit: 'gmail', providerAccountId: `ca_${tag}`, providerConfirmedAt: new Date(), connectKind: 'signIn', ...extra },
    });

  it('a card asked while the provider’s "signed in" is being saved ends with it', async () => {
    setAdapterForTests(fake());
    const connection = await gmail({ providerConfirmedAt: null });
    const grant = (await grantToBrick(sara, connection.id, brick))!;
    const held = await gate('app_connections', `NEW.provider_confirmed_at IS NOT NULL AND OLD.provider_confirmed_at IS NULL`, 'UPDATE');
    const confirming = confirmReadyMade(connection);
    await heldUp(confirming);
    const action = await ask(grant.id);
    await held.open();
    expect(await confirming).not.toBeNull();
    expect(await readRequest(brick, action.id)).toMatchObject({ status: 'closed', closedReason: 'signed_in_again' });
  });

  it('an App that stops needing a sign-in drops its account, and what was approved for it ends', async () => {
    setAdapterForTests(fake());
    const connection = await gmail({ signInLostAt: new Date() });
    const grant = (await grantToBrick(sara, connection.id, brick))!;
    const waiting = await ask(grant.id);
    await prisma.providerApp.update({ where: { key: 'gmail' }, data: { connect: 'none' } });
    forgetProviderRows();
    try {
      await connectReadyMade(sara, 'gmail', 'https://play.example/back');
    } finally {
      await prisma.providerApp.update({ where: { key: 'gmail' }, data: { connect: 'signIn' } });
      forgetProviderRows();
    }
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).providerAccountId).toBeNull();
    expect(await readRequest(brick, waiting.id)).toMatchObject({ status: 'closed', closedReason: 'signed_in_again' });
  });

  describe('a card claimed just before a new sign-in is not sent by the last server step', () => {
    it('the use check, for an App the bot server calls itself', async () => {
      const connection = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Notes', serverUrl: 'https://notes.example/mcp' } });
      const grant = (await grantToBrick(sara, connection.id, brick))!;
      const before = await claimedCard(grant.id);
      const use = (callId: string) => checkAppUse(brick, grant.id, { requesterKey: `sara-${tag}`, callId });
      expect(await use(before.attemptId)).toMatchObject({ allowed: true });
      await signIn(grant.id);
      expect(await use(before.attemptId)).toMatchObject({ allowed: false });
      // The bot server adds to the id when one call reaches several Apps or is tried again without a session
      expect(await use(`${before.attemptId}:no-session`)).toMatchObject({ allowed: false });
      expect(await use((await claimedCard(grant.id)).attemptId)).toMatchObject({ allowed: true });
      expect(await use('toolu_no_card')).toMatchObject({ allowed: true });
    });

    it('a ready-made App, by use and by link', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      const connection = await prisma.appConnection.create({
        data: { ownerId: sara, name: 'Gmail', serverUrl: 'https://mcp.example/x/mcp', source: 'ready_made', providerToolkit: 'gmail', providerAccountId: `ca_${tag}`, providerConfirmedAt: new Date(), connectKind: 'signIn' },
      });
      const grant = (await grantToBrick(sara, connection.id, brick))!;
      const started = await claimedCard(grant.id);
      await signIn(grant.id);
      const base = { botId: brick, connectionId: connection.id, ownerId: sara };
      await runReadyMade({ ...base, tool: 'GMAIL_SEND_EMAIL', arguments: {}, callId: started.attemptId });
      const linked = await linkReadyMade({ ...base, sessionId: null, callId: started.attemptId, message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'GMAIL_SEND_EMAIL', arguments: {} } } });
      expect(adapter.use).not.toHaveBeenCalled();
      expect(adapter.callLink).not.toHaveBeenCalled();
      expect(linked).toMatchObject({ status: 'done', answer: { body: expect.stringContaining('Nothing was sent') } });
    });

    it('GitHub', async () => {
      const connection = await prisma.appConnection.create({
        data: { ownerId: sara, name: 'GitHub', serverUrl: 'https://api.github.com', authType: 'oauth', source: 'github', catalogKey: '@github', authConfig: encryptApiKey(JSON.stringify({ provider: 'github', accessToken: 'ghu_1', login: 'sara-gh' })) },
      });
      const grant = (await grantToBrick(sara, connection.id, brick))!;
      const started = await claimedCard(grant.id);
      await signIn(grant.id);
      const github = jest.fn(async () => new Response('{}', { status: 201 }));
      const answer = await linkGitHub(
        { botId: brick, serverId: grant.id, connectionId: connection.id, ownerId: sara, callId: started.attemptId, message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'github_create_issue', arguments: { repo: 'noor/site', title: 'x' } } } },
        github as unknown as typeof fetch,
      );
      expect(github).not.toHaveBeenCalled();
      expect(answer).toMatchObject({ status: 'done', answer: { body: expect.stringContaining('Nothing was sent') } });
    });

    it('a key App', async () => {
      const deps = { resolve: async () => [{ address: '93.184.216.34', family: 4 }], send: jest.fn(async () => ({ status: 404, redirected: false, body: '{}', truncated: false, contentType: 'application/json' })) };
      const form = await openKeyForm({ ownerId: sara, service: 'examplepay' });
      const app = await submitKey({ requestId: form.id, ownerId: sara, key: `sk_test_${'a'.repeat(32)}` }, deps);
      const grant = (await prisma.botMcpServer.findFirst({ where: { botId: brick, connectionId: app.id } }))!;
      const { definitionHash } = await prisma.appConnection.findUniqueOrThrow({ where: { id: app.id } });
      const started = await claimedCard(grant.id);
      await signIn(grant.id);
      deps.send.mockClear();
      const outcome = await runKeyApp({ botId: brick, serverId: grant.id, requesterKey: `sara-${tag}`, callId: started.attemptId, operation: 'lookUpPayment', arguments: { chargeId: 'chg_1' }, definitionHash: definitionHash! }, deps);
      expect(outcome).toMatchObject({ status: 'refused' });
      expect(deps.send).not.toHaveBeenCalled();
    });
  });

  describe('a new key, address or sign-in type on a Brick’s own server ends what was approved', () => {
    type Case = [string, { authType?: string }, Record<string, unknown>];
    const save = async (serverId: string, body: Record<string, unknown>) => {
      mockUser.current = { id: sara };
      const answer = await PATCH(new NextRequest(`http://localhost/api/bots/${brick}/mcp-servers/${serverId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: brick, serverId }) });
      expect(answer.status).toBe(200);
    };
    const prepared = async (extra: Record<string, unknown> = {}) => {
      const server = await own(extra);
      const waiting = await ask(server.id);
      await tap(await ask(server.id), 'approveAndRemember');
      return { server, waiting };
    };
    const oauth = () => encryptApiKey(JSON.stringify({ clientId: 'c', authorizeUrl: 'https://id.example.com/auth', tokenUrl: 'https://id.example.com/token', accessToken: 'at-1', scopes: 'mcp' }));

    it.each<Case>([
      ['a new token', {}, { authConfig: 'token-2' }],
      ['a new address', {}, { serverUrl: 'https://elsewhere.example.com/mcp' }],
      ['another sign-in type', {}, { authType: 'api-key', authConfig: 'token-1' }],
      ['sign-in turned off', {}, { authType: 'none' }],
      ['another identity server', { authType: 'oauth' }, { authConfig: JSON.stringify({ clientId: 'c', authorizeUrl: 'https://other.example.com/auth', tokenUrl: 'https://other.example.com/token' }) }],
    ])('%s', async (_name, row, body) => {
      const { server, waiting } = await prepared(row.authType === 'oauth' ? { authType: 'oauth', authConfig: oauth() } : row);
      await save(server.id, body);
      expect(await readRequest(brick, waiting.id)).toMatchObject({ status: 'closed', closedReason: 'signed_in_again' });
      expect(await liveGrants()).toBe(0);
    });

    it.each<Case>([
      ['a new name', {}, { name: 'Renamed' }],
      ['headers', {}, { headers: { 'x-team': 'a' } }],
      ['the same token saved again', {}, { name: 'Own', authConfig: 'token-1', authType: 'bearer', serverUrl: 'https://own.example/mcp' }],
      ['the scopes of a sign-in', { authType: 'oauth' }, { authConfig: JSON.stringify({ scopes: 'mcp more' }) }],
    ])('%s ends nothing', async (_name, row, body) => {
      const { server, waiting } = await prepared(row.authType === 'oauth' ? { authType: 'oauth', authConfig: oauth() } : row);
      await save(server.id, body);
      expect(await readRequest(brick, waiting.id)).toMatchObject({ status: 'waiting' });
      expect(await liveGrants()).toBe(1);
    });

    it('writes the new token in the same step', async () => {
      const { server } = await prepared();
      await save(server.id, { authConfig: 'token-2' });
      expect(decryptApiKey((await prisma.botMcpServer.findUniqueOrThrow({ where: { id: server.id } })).authConfig!)).toBe('token-2');
    });
  });

  describe('removing a repository key ends what was approved when the account changes', () => {
    const answers = (login: string) => jest.fn(async (url: string) => new Response(JSON.stringify(String(url).endsWith('/user') ? { login } : { full_name: 'noor/site', permissions: { push: true } }), { status: 200 })) as unknown as typeof fetch;
    const prepared = async (keyLogin: string) => {
      const hub = await prisma.appConnection.create({
        data: { ownerId: sara, name: 'GitHub', serverUrl: 'https://api.github.com', authType: 'oauth', source: 'github', catalogKey: '@github', authConfig: encryptApiKey(JSON.stringify({ provider: 'github', accessToken: 'ghu_1', login: 'sara-gh' })) },
      });
      const grant = (await grantToBrick(sara, hub.id, brick))!;
      expect(await saveRepoKey(hub.id, 'noor/site', 'github_pat_key', answers(keyLogin))).toMatchObject({ status: 'saved' });
      const waiting = await ask(grant.id);
      await tap(await ask(grant.id), 'approveAndRemember');
      return { hub, waiting };
    };
    const ways: [string, (connectionId: string) => Promise<unknown>][] = [
      ['removed by hand', (id) => dropRepoKey(id, 'noor/site')],
      ['refused by GitHub', (id) => repoKeyRefused(id, 'noor/site', 'github_pat_key')],
    ];

    it.each(ways)('%s', async (_name, remove) => {
      const { hub, waiting } = await prepared('noor-bot');
      await remove(hub.id);
      expect(await readRequest(brick, waiting.id)).toMatchObject({ status: 'closed', closedReason: 'signed_in_again' });
      expect(await liveGrants()).toBe(0);
    });

    it.each(ways)('%s: a key of the same account ends nothing', async (_name, remove) => {
      const { hub, waiting } = await prepared('Sara-GH');
      await remove(hub.id);
      expect(await readRequest(brick, waiting.id)).toMatchObject({ status: 'waiting' });
      expect(await liveGrants()).toBe(1);
    });
  });

  it('taps, claims, ends of runs, cards and lookups all at once with sign-ins never deadlock', async () => {
    const connection = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Notes', serverUrl: 'https://notes.example/mcp' } });
    const grant = (await grantToBrick(sara, connection.id, brick))!;
    const server = await own();
    for (let round = 0; round < 6; round += 1) {
      const waiting = await Promise.all([ask(grant.id), ask(server.id)]);
      const approved = await Promise.all([ask(grant.id), ask(server.id)]);
      for (const action of approved) await tap(action);
      const running = await Promise.all([claimedCard(grant.id), claimedCard(server.id)]);
      const results = await Promise.allSettled([
        prisma.$transaction((tx) => endApprovalsForSignIn(tx, { connectionId: connection.id }), { timeout: 20_000 }),
        ...waiting.map((action) => tap(action, 'approveAndRemember')),
        ...approved.map((action) => claim(brick, action.id)),
        ...running.map((one) => finishAttempt(brick, one.action.id, { attemptId: one.attemptId, outcome: 'notSent' })),
        signIn(server.id),
        ask(grant.id),
        findGrant(brick, lookup(server.id)),
        round % 2 ? prisma.$transaction((tx) => endAllApprovals(tx, brick), { timeout: 20_000 }) : checkAppUse(brick, grant.id, { requesterKey: `sara-${tag}`, callId: running[0].attemptId }),
      ]);
      expect(results.filter((result) => result.status === 'rejected')).toEqual([]);
      // Nothing from before the sign-ins is left to run or to allow: an approved card was claimed before the end of it, or is closed
      for (const action of [...waiting, ...running.map((one) => one.action)]) expect((await readRequest(brick, action.id)).status).toBe('closed');
      for (const action of approved) expect(['closed', 'running']).toContain((await readRequest(brick, action.id)).status);
      expect(await liveGrants()).toBe(0);
      await prisma.botActionGrant.deleteMany({ where: { botId: brick } });
      await prisma.botActionRequest.deleteMany({ where: { botId: brick } });
    }
  }, 60_000);
});

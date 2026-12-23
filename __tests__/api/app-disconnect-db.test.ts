/**
 * Disconnect removes what is stored for an App outside Universe's own rows: the sign-in at the App company (retried until it is gone,
 * never one another connection still names) and the words on approval cards. A real database and a FAKE adapter. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const mockUser: { current: { id: string; email?: string | null } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

import * as Sentry from '@sentry/nextjs';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { AdapterError, setAdapterForTests, type ReadyMadeAdapter } from '@/lib/app-adapter';
import { accountHome, noteChatSignIn, runAccountRemovals, searchAccounts } from '@/lib/app-account-removal';
import { createConnection, disconnect as disconnectConnection, grantToBrick, removeGrant } from '@/lib/app-connections';
import { connectReadyMade, linkReadyMade } from '@/lib/app-adapter/ready-made';
import { saveReadyMadeApps, forgetOverrides } from '@/lib/app-adapter/settings';
import { claim, createRequest, decide, endApprovalsForServers, finishAttempt, readRequest } from '@/lib/bot-actions';
import { createBrick } from '@/lib/brick-create';
import { DELETE as disconnectApp } from '@/app/api/me/apps/[connectionId]/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const APP = `tracker-${tag}`;
const account = (name: string) => `ca_${name}_${tag}`;
const MINUTE = 60_000;
const later = (ms: number) => new Date(Date.now() + ms);

let sara = '';
let omar = '';
let saraBrick = '';
let saraStudio = '';
const keyBefore = process.env.ENCRYPTION_KEY;
const addressBefore = process.env.NEXT_PUBLIC_API_URL;
const HERE = 'https://orbit.example';
const ELSEWHERE = 'https://other-orbit.example';
const HOUR = 60 * MINUTE;

const fake = () => {
  let started = 0;
  const adapter = {
    startConnect: jest.fn(async () => ({ redirectUrl: 'https://connect.example/sign-in', providerAccountId: account(`new${++started}`), expiresAt: null })),
    connectionStatus: jest.fn(async (): Promise<'active' | 'pending' | 'failed'> => 'active'),
    appLink: jest.fn(async () => ({ url: `https://mcp.example/${tag}/mcp` })),
    callLink: jest.fn(async () => ({ status: 200, contentType: null, sessionId: null, body: '' })),
    use: jest.fn(async () => ({ ok: true, data: null, error: null, providerCallId: null })),
    endConnectedAccount: jest.fn(async (_providerAccountId: string): Promise<boolean> => true),
    listAccounts: jest.fn(async (_input: { person: string; toolkit: string }): Promise<{ id: string; createdAt: number | null }[]> => []),
  } satisfies ReadyMadeAdapter;
  return adapter;
};

const connected = (ownerId: string, providerAccountId: string | null, toolkit = APP) =>
  createConnection(ownerId, { name: 'Tracker', serverUrl: `https://mcp.example/${tag}/mcp`, authType: 'none', authConfig: undefined, source: 'ready_made', providerToolkit: toolkit, providerAccountId });

async function disconnect(ownerId: string, connectionId: string): Promise<number> {
  mockUser.current = { id: ownerId };
  const response = await disconnectApp(new NextRequest(`http://localhost/api/me/apps/${connectionId}`, { method: 'DELETE' }), { params: Promise.resolve({ connectionId }) });
  return response.status;
}

/** Which server is taken to have made what was stored before addresses were recorded, and since when. */
const home = async (address: string, since = later(-HOUR)) => {
  await prisma.appSetting.deleteMany({ where: { key: 'apps:account-home' } });
  await prisma.appSetting.create({ data: { key: 'apps:account-home', value: { address, since: since.toISOString() } } });
};
const madeBy = (connectionId: string, accountMadeBy: string | null) => prisma.appConnection.update({ where: { id: connectionId }, data: { accountMadeBy } });

const queued = () => prisma.appAccountRemoval.findMany({ where: { providerAccountId: { endsWith: tag } }, orderBy: { providerAccountId: 'asc' } });

/** A card with a message on it, made the way the bot server makes one, and the remembered approval that came with it. */
const asked = (serverId: string, text: string) => ({
  requesterKey: `sara-${tag}`, conversationKey: 'dm', connectionRef: serverId, toolName: 'send_message', heading: 'changesThings' as const, toolFingerprint: 'fp', policyRevision: 1,
  proposalKey: `p-${randomUUID()}`, arguments: { to: '+96550000000', text }, rememberScope: { fixed: { to: '+96550000000' }, varies: ['text'] },
});

async function card(botId: string, serverId: string, text: string) {
  const request = asked(serverId, text);
  const { proposalKey: _key, arguments: _args, rememberScope: _scope, ...base } = request;
  const { action } = await createRequest(botId, request);
  const grant = await prisma.botActionGrant.create({
    data: { ...base, botId, fromRequestId: action.id, scope: { fixed: { to: '+96550000000' }, varies: ['text'] }, idleMinutes: 60, idleExpiresAt: later(60 * MINUTE), absoluteExpiresAt: later(8 * 60 * MINUTE) },
  });
  return { id: action.id, botId, grantId: grant.id };
}

run('disconnecting an App removes what is stored for it, in a real database', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
    process.env.NEXT_PUBLIC_API_URL = HERE;
    const person = (name: string) => prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
    sara = (await person('sara')).id;
    omar = (await person('omar')).id;
    saraBrick = (await createBrick({ ownerId: sara, name: 'Brick' })).id;
    saraStudio = (await createBrick({ ownerId: sara, name: 'Studio Brick' })).id;
  });

  // The timer's work is every account that is due, so what other suites left written down is cleared first
  beforeEach(async () => {
    process.env.NEXT_PUBLIC_API_URL = HERE;
    await prisma.appAccountRemoval.deleteMany({});
    await prisma.appAccountSearch.deleteMany({});
    await prisma.appChatSignIn.deleteMany({});
    await home(HERE);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    jest.mocked(Sentry.captureException).mockClear();
    setAdapterForTests(undefined);
    mockUser.current = null;
    forgetOverrides();
    await prisma.appConnection.deleteMany({ where: { ownerId: { in: [sara, omar] } } });
    await prisma.botActionRequest.deleteMany({ where: { botId: { in: [saraBrick, saraStudio] } } });
    await prisma.botActionGrant.deleteMany({ where: { botId: { in: [saraBrick, saraStudio] } } });
    await prisma.appAccountRemoval.deleteMany({ where: { providerAccountId: { endsWith: tag } } });
    await prisma.appSetting.deleteMany({ where: { key: { in: ['ready-made-apps', 'apps:account-home'] } } });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: [sara, omar] } } });
    if (keyBefore === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = keyBefore;
    if (addressBefore === undefined) delete process.env.NEXT_PUBLIC_API_URL;
    else process.env.NEXT_PUBLIC_API_URL = addressBefore;
    await prisma.$disconnect();
  });

  it('removes the stored sign-in once, and only on disconnect: taking one Brick off leaves it for the others', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    const connection = await connected(sara, account('shared'));
    await grantToBrick(sara, connection.id, saraBrick);
    await grantToBrick(sara, connection.id, saraStudio);

    expect(await removeGrant(sara, connection.id, saraBrick)).toBe(true);
    await runAccountRemovals(later(MINUTE));
    expect(adapter.endConnectedAccount).not.toHaveBeenCalled();

    expect(await disconnect(sara, connection.id)).toBe(204);
    expect(adapter.endConnectedAccount.mock.calls).toEqual([[account('shared')]]);
    expect(await queued()).toEqual([]);
  });

  it('leaves an account another connection still names, until that one is disconnected too', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    const hers = await connected(sara, account('both'));
    const his = await connected(omar, account('both'));

    expect(await disconnect(sara, hers.id)).toBe(204);
    expect(adapter.endConnectedAccount).not.toHaveBeenCalled();
    expect(await queued()).toEqual([]);

    expect(await disconnect(omar, his.id)).toBe(204);
    expect(adapter.endConnectedAccount.mock.calls).toEqual([[account('both')]]);
  });

  it('disconnects at once when the company cannot be reached, and tries again with growing waits until it is gone', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const adapter = fake();
    adapter.endConnectedAccount.mockRejectedValue(new Error('fetch failed'));
    setAdapterForTests(adapter);
    const connection = await connected(sara, account('down'));

    expect(await disconnect(sara, connection.id)).toBe(204);
    expect(await prisma.appConnection.count({ where: { id: connection.id } })).toBe(0);
    expect(await queued()).toMatchObject([{ providerAccountId: account('down'), attempts: 1, lastError: 'fetch failed' }]);

    // Not due yet
    adapter.endConnectedAccount.mockClear();
    await runAccountRemovals();
    expect(adapter.endConnectedAccount).not.toHaveBeenCalled();

    // Each try that fails waits twice as long, never past a day, and from the fifth on it is reported
    adapter.endConnectedAccount.mockResolvedValue(false);
    let now = later(0);
    const waits: number[] = [];
    for (let attempt = 2; attempt <= 13; attempt += 1) {
      now = new Date((await queued())[0].nextTryAt.getTime() + 1);
      await runAccountRemovals(now);
      const [row] = await queued();
      expect(row.attempts).toBe(attempt);
      waits.push(row.nextTryAt.getTime() - now.getTime());
    }
    expect(waits.slice(0, 3)).toEqual([2 * MINUTE, 4 * MINUTE, 8 * MINUTE]);
    expect(waits.at(-1)).toBe(24 * 60 * MINUTE);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);

    adapter.endConnectedAccount.mockResolvedValue(true);
    await runAccountRemovals(new Date((await queued())[0].nextTryAt.getTime() + 1));
    expect(await queued()).toEqual([]);
  });

  it('does not keep the person waiting for a company that never answers', async () => {
    const adapter = fake();
    adapter.endConnectedAccount.mockImplementation(() => new Promise<boolean>(() => undefined));
    setAdapterForTests(adapter);
    const connection = await connected(sara, account('silent'));
    expect(await disconnect(sara, connection.id)).toBe(204);
    expect(await queued()).toMatchObject([{ providerAccountId: account('silent'), attempts: 1 }]);
  });

  it('keeps it written down while Apps are off on this Orbit, and removes it when they are on again', async () => {
    setAdapterForTests(null);
    const connection = await connected(sara, account('off'));
    expect(await disconnect(sara, connection.id)).toBe(204);
    await runAccountRemovals(later(MINUTE));
    expect(await queued()).toMatchObject([{ providerAccountId: account('off'), attempts: 0 }]);

    const adapter = fake();
    setAdapterForTests(adapter);
    await runAccountRemovals(later(MINUTE));
    expect(adapter.endConnectedAccount.mock.calls).toEqual([[account('off')]]);
    expect(await queued()).toEqual([]);
  });

  it('removes the sign-in a new one replaced, and keeps the new one', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    await saveReadyMadeApps({ apps: { [APP]: { name: 'Tracker', authConfigId: 'ac_1', enabled: true } } }, sara);
    const connection = await connected(sara, account('old'));
    await prisma.appConnection.update({ where: { id: connection.id }, data: { signInLostAt: new Date() } });

    await connectReadyMade(sara, APP, 'https://game.example/return');
    await runAccountRemovals(later(MINUTE));
    expect(adapter.endConnectedAccount.mock.calls).toEqual([[account('old')]]);
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).providerAccountId).toBe(account('new1'));
  });

  it('removes the sign-ins of a person who is deleted', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    const gone = await prisma.user.create({ data: { uuid: `gone-${tag}`, email: `gone-${tag}@example.test`, name: 'gone' } });
    await connected(gone.id, account('gone'));
    await prisma.user.delete({ where: { id: gone.id } });
    await runAccountRemovals(later(MINUTE));
    expect(adapter.endConnectedAccount.mock.calls).toEqual([[account('gone')]]);
  });

  it('asks nothing of the company for an App that needs no sign-in', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    const connection = await connected(sara, null);
    expect(await disconnect(sara, connection.id)).toBe(204);
    expect(adapter.endConnectedAccount).not.toHaveBeenCalled();
  });

  it('clears the words on its approval cards, also of a Brick taken off it earlier, and no other App’s', async () => {
    setAdapterForTests(fake());
    const connection = await connected(sara, account('cards'));
    const other = await connected(sara, account('other'), `other-${tag}`);
    const onBrick = (await grantToBrick(sara, connection.id, saraBrick))!;
    const onStudio = (await grantToBrick(sara, connection.id, saraStudio))!;
    const kept = (await grantToBrick(sara, other.id, saraBrick))!;

    const waiting = await card(saraBrick, onBrick.id, 'see you at five');
    const done = await card(saraStudio, onStudio.id, 'the invoice is paid');
    await prisma.botActionRequest.update({ where: { id: done.id }, data: { status: 'done', approvedAt: new Date(), finishedAt: new Date() } });
    const untouched = await card(saraBrick, kept.id, 'another App');
    expect(await removeGrant(sara, connection.id, saraStudio)).toBe(true);
    // Taking a Brick off keeps the card's words: only disconnect clears them
    expect((await readRequest(saraStudio, done.id)).arguments).toMatchObject({ text: 'the invoice is paid' });

    expect(await disconnect(sara, connection.id)).toBe(204);

    for (const { id, botId, grantId } of [waiting, done]) {
      expect(await readRequest(botId, id)).toMatchObject({ arguments: {}, rememberScope: null });
      expect((await prisma.botActionGrant.findUniqueOrThrow({ where: { id: grantId } })).scope).toEqual({ fixed: {}, varies: [] });
    }
    // How each ended is still known
    expect((await readRequest(saraBrick, waiting.id)).status).toBe('closed');
    expect((await readRequest(saraStudio, done.id)).status).toBe('done');
    expect(await readRequest(saraBrick, untouched.id)).toMatchObject({ arguments: { text: 'another App' }, status: 'waiting' });
    expect((await prisma.botActionGrant.findUniqueOrThrow({ where: { id: untouched.grantId } })).scope).toMatchObject({ fixed: { to: '+96550000000' } });
  });

  it('removes an account only at the server that made it', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    const connection = await connected(sara, account('theirs'));
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).accountMadeBy).toBe(HERE);
    await madeBy(connection.id, ELSEWHERE);

    expect(await disconnect(sara, connection.id)).toBe(204);
    await runAccountRemovals(later(48 * HOUR));
    expect(adapter.endConnectedAccount).not.toHaveBeenCalled();
    expect(await queued()).toMatchObject([{ providerAccountId: account('theirs'), madeBy: ELSEWHERE, stopped: 'other_server' }]);
  });

  it('takes a connection from before the server was recorded as made by the first server that ran on this database', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    const mine = await connected(sara, account('before'));
    await madeBy(mine.id, null);
    expect(await disconnect(sara, mine.id)).toBe(204);
    expect(adapter.endConnectedAccount.mock.calls).toEqual([[account('before')]]);

    adapter.endConnectedAccount.mockClear();
    await home(ELSEWHERE);
    const theirs = await connected(sara, account('earlier'));
    await madeBy(theirs.id, null);
    expect(await disconnect(sara, theirs.id)).toBe(204);
    expect(adapter.endConnectedAccount).not.toHaveBeenCalled();
  });

  it('records that first server once, and only one that is reachable over https', async () => {
    await prisma.appSetting.deleteMany({ where: { key: 'apps:account-home' } });
    process.env.NEXT_PUBLIC_API_URL = 'http://admin.bawes.localhost';
    expect(await accountHome()).toBeNull();
    process.env.NEXT_PUBLIC_API_URL = `${HERE}/`;
    const first = await accountHome();
    expect(first?.address).toBe(HERE);
    process.env.NEXT_PUBLIC_API_URL = ELSEWHERE;
    expect(await accountHome()).toEqual(first);
  });

  it('removes sign-ins made inside a chat when the App is disconnected, and only those this server made that nothing names', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    await saveReadyMadeApps({ apps: { [APP]: { name: 'Tracker', authConfigId: 'ac_1', enabled: true } } }, sara);
    const connection = await connected(sara, account('button'));
    const grant = (await grantToBrick(sara, connection.id, saraBrick))!;
    const elsewhere = await connected(omar, account('named'));

    // The chat's sign-in step, passed on by this server as the Brick calls it
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'COMPOSIO_MANAGE_CONNECTIONS', arguments: { toolkits: [APP] } } };
    expect(await linkReadyMade({ botId: saraBrick, connectionId: connection.id, ownerId: sara, message, sessionId: null, callId: `chat-${randomUUID()}` })).toMatchObject({ status: 'done' });
    expect(adapter.callLink).toHaveBeenCalledTimes(1);
    expect(grant.id).toBeTruthy();

    const now = Date.now();
    adapter.listAccounts.mockResolvedValue([
      // The connection's own, which the company lists too: removed once
      { id: account('button'), createdAt: now - 2 * HOUR },
      { id: account('chat'), createdAt: now },
      { id: account('named'), createdAt: now },
      // Made at a time this server passed no sign-in on, after it began recording: not its own
      { id: account('unknown'), createdAt: now - 30 * MINUTE },
      { id: account('old'), createdAt: now - 2 * HOUR },
      { id: account('untimed'), createdAt: null },
    ]);
    expect(await disconnect(sara, connection.id)).toBe(204);
    expect(adapter.listAccounts.mock.calls).toEqual([[{ person: sara, toolkit: APP }]]);
    expect(adapter.endConnectedAccount.mock.calls.map(([id]) => id).sort()).toEqual([account('button'), account('chat'), account('old')].sort());
    expect(await queued()).toEqual([]);
    expect(await prisma.appAccountSearch.count()).toBe(0);
    expect(await prisma.appChatSignIn.count({ where: { ownerId: sara } })).toBe(0);
    expect(await prisma.appConnection.count({ where: { id: elsewhere.id } })).toBe(1);
  });

  it('leaves the other sign-ins to the server that made them', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    await home(ELSEWHERE);
    await noteChatSignIn(sara, APP, ['COMPOSIO_MANAGE_CONNECTIONS']);
    await prisma.appChatSignIn.updateMany({ data: { madeBy: ELSEWHERE } });
    const connection = await connected(sara, account('far'));
    await madeBy(connection.id, ELSEWHERE);
    adapter.listAccounts.mockResolvedValue([{ id: account('chat2'), createdAt: Date.now() }, { id: account('old2'), createdAt: Date.now() - 2 * HOUR }]);
    expect(await disconnect(sara, connection.id)).toBe(204);
    await runAccountRemovals(later(48 * HOUR));
    expect(adapter.endConnectedAccount).not.toHaveBeenCalled();
  });

  it('looks for the other sign-ins again when the company cannot be reached', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const adapter = fake();
    setAdapterForTests(adapter);
    const connection = await connected(sara, account('later'));
    adapter.listAccounts.mockRejectedValueOnce(new Error('fetch failed'));
    expect(await disconnectConnection(sara, connection.id)).toBe(true);
    expect(await prisma.appAccountSearch.findMany()).toMatchObject([{ ownerId: sara, toolkit: APP, attempts: 1, lastError: 'fetch failed' }]);

    adapter.listAccounts.mockResolvedValue([{ id: account('old3'), createdAt: Date.now() - 2 * HOUR }]);
    await runAccountRemovals(later(MINUTE * 2));
    expect(adapter.endConnectedAccount.mock.calls).toEqual([[account('later')], [account('old3')]]);
    expect(await prisma.appAccountSearch.count()).toBe(0);
    await searchAccounts(sara, APP);
    expect(adapter.listAccounts).toHaveBeenCalledTimes(2);
  });

  it('reports a refusal once, and stops to wait for a person when the request is called wrong', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const adapter = fake();
    setAdapterForTests(adapter);
    const refusal = (status: number) => new AdapterError('provider', `Provider answered ${status}`, status);

    adapter.endConnectedAccount.mockRejectedValue(refusal(400));
    const wrong = await connected(sara, account('wrong'));
    expect(await disconnect(sara, wrong.id)).toBe(204);
    expect(await queued()).toMatchObject([{ stopped: 'needs_person', attempts: 1 }]);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    adapter.endConnectedAccount.mockClear();
    await runAccountRemovals(later(72 * HOUR));
    expect(adapter.endConnectedAccount).not.toHaveBeenCalled();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);

    jest.mocked(Sentry.captureException).mockClear();
    await prisma.appAccountRemoval.deleteMany({});
    for (const status of [401, 403]) {
      adapter.endConnectedAccount.mockRejectedValue(refusal(status));
      const connection = await connected(sara, account(`refused${status}`), `app${status}-${tag}`);
      expect(await disconnect(sara, connection.id)).toBe(204);
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await runAccountRemovals(new Date((await prisma.appAccountRemoval.findUniqueOrThrow({ where: { providerAccountId: account(`refused${status}`) } })).nextTryAt.getTime() + 1));
      }
      expect(await prisma.appAccountRemoval.findUniqueOrThrow({ where: { providerAccountId: account(`refused${status}`) } })).toMatchObject({ stopped: null });
    }
    expect(Sentry.captureException).toHaveBeenCalledTimes(2);
  });

  it('saves no card for an App that is no longer on the Brick', async () => {
    setAdapterForTests(fake());
    const connection = await connected(sara, account('late'));
    const taken = (await grantToBrick(sara, connection.id, saraStudio))!;
    const gone = (await grantToBrick(sara, connection.id, saraBrick))!;
    expect(await removeGrant(sara, connection.id, saraStudio)).toBe(true);
    await expect(createRequest(saraStudio, asked(taken.id, 'too late'))).rejects.toMatchObject({ status: 409, code: 'connection_gone' });
    expect(await disconnect(sara, connection.id)).toBe(204);
    await expect(createRequest(saraBrick, asked(gone.id, 'too late'))).rejects.toMatchObject({ status: 409, code: 'connection_gone' });
    expect(await prisma.botActionRequest.count({ where: { botId: { in: [saraBrick, saraStudio] } } })).toBe(0);
  });

  // A transaction of ours is left open at the step in question, so the other side really does arrive while it is under way
  const heldOpen = async (inside: (tx: Prisma.TransactionClient) => Promise<unknown>, meanwhile: () => Promise<unknown>) => {
    let release = () => undefined as void;
    let reached = () => undefined as void;
    const holding = new Promise<void>((resolve) => (release = resolve));
    const there = new Promise<void>((resolve) => (reached = resolve));
    const first = prisma.$transaction(async (tx) => {
      await inside(tx);
      reached();
      await holding;
    });
    await there;
    const second = meanwhile().then((value) => ({ value, error: null }), (error: unknown) => ({ value: null, error }));
    await new Promise((resolve) => setTimeout(resolve, 500));
    release();
    await first;
    return second;
  };

  it('saves no card while the App’s row is being removed', async () => {
    setAdapterForTests(null);
    const connection = await connected(sara, account('removing'));
    const grant = (await grantToBrick(sara, connection.id, saraBrick))!;
    const result = await heldOpen(
      async (tx) => {
        await endApprovalsForServers(tx, [grant.id]);
        await tx.botMcpServer.delete({ where: { id: grant.id } });
      },
      () => createRequest(saraBrick, asked(grant.id, 'at the same moment')),
    );
    expect(result.error).toMatchObject({ code: 'connection_gone' });
    expect(await prisma.botActionRequest.count({ where: { botId: saraBrick } })).toBe(0);
  });

  it('keeps no words of a card being saved when the disconnect arrives', async () => {
    setAdapterForTests(null);
    const connection = await connected(sara, account('saving'));
    const grant = (await grantToBrick(sara, connection.id, saraBrick))!;
    const template = await card(saraBrick, grant.id, 'first');
    const stored = await prisma.botActionRequest.findUniqueOrThrow({ where: { id: template.id } });
    const id = randomUUID();
    const result = await heldOpen(
      async (tx) => {
        // What createRequest does: the row held, then the card saved
        await tx.$queryRaw`SELECT "id" FROM "bot_mcp_servers" WHERE "id" = ${grant.id} FOR SHARE`;
        await tx.botActionRequest.create({ data: { ...stored, id, proposalKey: `late-${id}`, rememberScope: Prisma.DbNull } });
      },
      () => disconnectConnection(sara, connection.id),
    );
    expect(result).toEqual({ value: true, error: null });
    expect(await readRequest(saraBrick, id)).toMatchObject({ arguments: {}, status: 'closed', argumentsDigest: '' });
  });

  it('closes a running card as revoked when nothing was sent and its App is gone', async () => {
    setAdapterForTests(null);
    const connection = await connected(sara, account('running'));
    const grant = (await grantToBrick(sara, connection.id, saraBrick))!;
    const { action } = await createRequest(saraBrick, asked(grant.id, 'on its way'));
    await decide(saraBrick, action.id, { actorKey: `sara-${tag}`, revision: 1, decision: 'approve' });
    const run = await claim(saraBrick, action.id);
    if (!run.claimed) throw new Error('not claimed');
    expect(await disconnect(sara, connection.id)).toBe(204);
    expect(await finishAttempt(saraBrick, action.id, { attemptId: run.attemptId, outcome: 'notSent' })).toMatchObject({ status: 'closed', closedReason: 'revoked', arguments: {} });
  });

  it('keeps no digest of the words it cleared, and the same card asked again is still that card', async () => {
    setAdapterForTests(null);
    const connection = await connected(sara, account('digest'));
    const grant = (await grantToBrick(sara, connection.id, saraBrick))!;
    const request = asked(grant.id, 'a short message');
    const { action } = await createRequest(saraBrick, request);
    expect(action.argumentsDigest).toHaveLength(64);
    expect(await disconnect(sara, connection.id)).toBe(204);
    expect((await readRequest(saraBrick, action.id)).argumentsDigest).toBe('');
    expect(await createRequest(saraBrick, request)).toMatchObject({ created: false, action: { id: action.id, status: 'closed' } });
  });

  it('clears card words for an App added by its link too', async () => {
    setAdapterForTests(null);
    const connection = await createConnection(sara, { name: 'Calendar', serverUrl: `https://calendar-${tag}.example/mcp`, authType: 'bearer', authConfig: 'secret', source: 'link' });
    const grant = (await grantToBrick(sara, connection.id, saraBrick))!;
    const { id } = await card(saraBrick, grant.id, 'lunch');
    expect(await disconnect(sara, connection.id)).toBe(204);
    expect((await readRequest(saraBrick, id)).arguments).toEqual({});
    expect(await queued()).toEqual([]);
  });
});

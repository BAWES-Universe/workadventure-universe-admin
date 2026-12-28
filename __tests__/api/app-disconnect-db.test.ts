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
import { noteChatSignIn, recordedSince, runAccountRemovals, searchAccounts } from '@/lib/app-account-removal';
import { createConnection, disconnect as disconnectConnection, grantToBrick, removeGrant } from '@/lib/app-connections';
import { connectReadyMade, linkReadyMade } from '@/lib/app-adapter/ready-made';
import { saveReadyMadeApps, forgetOverrides } from '@/lib/app-adapter/settings';
import { takeBack } from '@/lib/app-sharing';
import { claim, createRequest, decide, endApprovalsForServers, finishAttempt, readRequest } from '@/lib/bot-actions';
import { createBrick } from '@/lib/brick-create';
import { DELETE as disconnectApp } from '@/app/api/me/apps/[connectionId]/route';
import { DELETE as removeFromBrick } from '@/app/api/bots/[id]/mcp-servers/[serverId]/route';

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
// Universe's own Orbit, and another server
const HERE = 'https://orbit.bawes.net';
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

/** Since when Universe's own Orbit has recorded which server made an account. */
const recordedFrom = async (since = later(-HOUR)) => {
  await prisma.appSetting.deleteMany({ where: { key: 'apps:accounts-recorded-since' } });
  await prisma.appSetting.create({ data: { key: 'apps:accounts-recorded-since', value: { since: since.toISOString() } } });
};
/** How many reports of one kind went to Sentry. */
const reports = (step: 'account-removal' | 'account-search') => jest.mocked(Sentry.captureException).mock.calls.filter(([, context]) => (context as { tags: { step: string } }).tags.step === step).length;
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
    await recordedFrom();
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
    await prisma.appSetting.deleteMany({ where: { key: { in: ['ready-made-apps', 'apps:accounts-recorded-since'] } } });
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
    let answer = (_removed: boolean) => undefined as void;
    adapter.endConnectedAccount.mockImplementation(() => new Promise<boolean>((resolve) => (answer = resolve)));
    setAdapterForTests(adapter);
    const connection = await connected(sara, account('silent'));
    expect(await disconnect(sara, connection.id)).toBe(204);
    expect(await queued()).toMatchObject([{ providerAccountId: account('silent'), attempts: 1 }]);
    // The call ends (the real one after 30 seconds at most)
    answer(true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await queued()).toEqual([]);
  });

  it('runs only a few removals at once while the company is slow, so the database stays free, and leaves the rest to the timer', async () => {
    const adapter = fake();
    const answers: (() => void)[] = [];
    adapter.endConnectedAccount.mockImplementation(() => new Promise<boolean>((resolve) => answers.push(() => resolve(true))));
    setAdapterForTests(adapter);
    const connections = [];
    for (let i = 0; i < 12; i += 1) connections.push(await connected(sara, account(`slow${i}`), `slow${i}-${tag}`));

    const disconnecting = Promise.allSettled(connections.map((connection) => disconnectConnection(sara, connection.id)));
    const pause = (ms: number) => new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms));
    try {
      await pause(2_000);
      // More disconnects than the pool has connections, and an unrelated query is still answered
      expect(await Promise.race([prisma.user.count().then(() => true), pause(2_000)])).toBe(true);
      expect(adapter.endConnectedAccount).toHaveBeenCalledTimes(3);
      // The timer adds none while those run
      await runAccountRemovals(later(MINUTE));
      expect(adapter.endConnectedAccount).toHaveBeenCalledTimes(3);
      expect((await disconnecting).map((one) => one.status)).toEqual(Array(12).fill('fulfilled'));
      // The others are as they were written down: not tried, and due
      const rows = await queued();
      expect(rows).toHaveLength(12);
      expect(rows.filter((row) => row.attempts === 0 && row.nextTryAt <= new Date())).toHaveLength(9);
    } finally {
      adapter.endConnectedAccount.mockResolvedValue(true);
      answers.forEach((answer) => answer());
      await disconnecting;
      await pause(500);
    }
    await runAccountRemovals(later(MINUTE));
    expect(await queued()).toEqual([]);
    expect(new Set(adapter.endConnectedAccount.mock.calls.map(([id]) => id)).size).toBe(12);
  }, 30_000);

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
    expect(reports('account-removal')).toBe(1);
  });

  it('takes what was stored before addresses were recorded only at Universe’s own Orbit address', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    const mine = await connected(sara, account('before'));
    await madeBy(mine.id, null);
    expect(await disconnect(sara, mine.id)).toBe(204);
    expect(adapter.endConnectedAccount.mock.calls).toEqual([[account('before')]]);

    adapter.endConnectedAccount.mockClear();
    process.env.NEXT_PUBLIC_API_URL = ELSEWHERE;
    const theirs = await connected(sara, account('earlier'));
    await madeBy(theirs.id, null);
    adapter.listAccounts.mockResolvedValue([{ id: account('old0'), createdAt: Date.now() - 2 * HOUR }]);
    expect(await disconnect(sara, theirs.id)).toBe(204);
    await runAccountRemovals(later(48 * HOUR));
    expect(adapter.endConnectedAccount).not.toHaveBeenCalled();
    // Kept on the books, and said once
    expect(await queued()).toMatchObject([{ providerAccountId: account('earlier'), madeBy: null, stopped: 'other_server' }]);
    expect(reports('account-removal')).toBe(1);
  });

  it('records since when, once, and only at Universe’s own Orbit address', async () => {
    await prisma.appSetting.deleteMany({ where: { key: 'apps:accounts-recorded-since' } });
    process.env.NEXT_PUBLIC_API_URL = ELSEWHERE;
    expect(await recordedSince()).toBeNull();
    expect(await prisma.appSetting.count({ where: { key: 'apps:accounts-recorded-since' } })).toBe(0);
    process.env.NEXT_PUBLIC_API_URL = `${HERE}/`;
    const first = await recordedSince();
    expect(first).toBeInstanceOf(Date);
    expect(await recordedSince()).toEqual(first);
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

  it('leaves a sign-in it cannot match for a person to look at, and removes nothing on a guess', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    await noteChatSignIn(sara, APP, ['COMPOSIO_MANAGE_CONNECTIONS']);
    await prisma.appChatSignIn.updateMany({ where: { ownerId: sara }, data: { at: later(-30 * MINUTE) } });
    const connection = await connected(sara, account('button2'));
    // The company made the chat's account ten minutes after the step: further apart than two clocks explain
    adapter.listAccounts.mockResolvedValue([{ id: account('late'), createdAt: Date.now() - 20 * MINUTE }]);
    expect(await disconnect(sara, connection.id)).toBe(204);
    await runAccountRemovals(later(48 * HOUR));
    expect(adapter.endConnectedAccount.mock.calls).toEqual([[account('button2')]]);
    expect(await prisma.appAccountSearch.findMany()).toMatchObject([{ ownerId: sara, toolkit: APP, stopped: 'needs_person', lastError: expect.stringContaining(account('late')) }]);
    expect(await prisma.appChatSignIn.count({ where: { ownerId: sara } })).toBe(1);
    expect(reports('account-search')).toBe(1);
  });

  it('does not let an account a connection names stand for a step, and writes down what it could not match', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    await noteChatSignIn(sara, APP, ['COMPOSIO_MANAGE_CONNECTIONS']);
    await prisma.appChatSignIn.updateMany({ where: { ownerId: sara }, data: { at: later(-30 * MINUTE) } });
    // A step from a server at another address is waiting too
    await prisma.appChatSignIn.create({ data: { ownerId: sara, toolkit: APP, madeBy: ELSEWHERE, at: later(-3 * HOUR) } });
    const connection = await connected(sara, account('button3'));
    // Their own button account was made a minute after the step; the chat's was made too late to match
    adapter.listAccounts.mockResolvedValue([
      { id: account('button3'), createdAt: Date.now() - 29 * MINUTE },
      { id: account('late3'), createdAt: Date.now() - 20 * MINUTE },
    ]);
    expect(await disconnect(sara, connection.id)).toBe(204);
    expect(adapter.endConnectedAccount.mock.calls).toEqual([[account('button3')]]);
    expect(await prisma.appAccountSearch.findMany()).toMatchObject([{ ownerId: sara, toolkit: APP, stopped: 'other_server', lastError: expect.stringContaining(account('late3')) }]);
    expect(await prisma.appChatSignIn.count({ where: { ownerId: sara, madeBy: HERE } })).toBe(1);
  });

  it('names every account to check, however many, and leaves nothing half written when a look stops part way', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    await noteChatSignIn(sara, APP, ['COMPOSIO_MANAGE_CONNECTIONS']);
    await prisma.appChatSignIn.updateMany({ where: { ownerId: sara }, data: { at: later(-30 * MINUTE) } });
    const connection = await connected(sara, account('button4'));
    const late = Array.from({ length: 12 }, (_, i) => account(`later${i}`));
    adapter.listAccounts.mockResolvedValue([
      // One the step did make, so there is something to queue
      { id: account('chat4'), createdAt: Date.now() - 30 * MINUTE },
      ...late.map((id) => ({ id, createdAt: Date.now() - 10 * MINUTE })),
    ]);
    await noteChatSignIn(sara, APP, ['COMPOSIO_MANAGE_CONNECTIONS']);
    await prisma.appChatSignIn.updateMany({ where: { ownerId: sara, at: { gt: later(-MINUTE) } }, data: { at: later(-20 * MINUTE) } });
    // The company does not answer at the disconnect, so the look waits for the timer
    adapter.listAccounts.mockRejectedValueOnce(new Error('fetch failed'));
    expect(await disconnect(sara, connection.id)).toBe(204);
    // Its next look reads everything and then cannot write
    const write = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('the books stopped answering'));
    try {
      await searchAccounts(sara, APP, later(48 * HOUR));
    } finally {
      write.mockRestore();
    }
    // Nothing of that look was kept, so nothing is mistaken for an account already dealt with
    expect((await queued()).map((row) => row.providerAccountId)).not.toContain(account('chat4'));
    await runAccountRemovals(later(96 * HOUR));
    const [search] = await prisma.appAccountSearch.findMany({ where: { ownerId: sara } });
    expect(search.stopped).toBe('needs_person');
    for (const id of late) expect(search.lastError).toContain(id);
    expect(adapter.endConnectedAccount.mock.calls).toContainEqual([account('chat4')]);
  });

  it('lets one account answer for one step only, so a late one for the other is left for a person', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    await noteChatSignIn(sara, APP, ['COMPOSIO_MANAGE_CONNECTIONS']);
    await prisma.appChatSignIn.updateMany({ where: { ownerId: sara }, data: { at: later(-30 * MINUTE) } });
    await noteChatSignIn(sara, APP, ['COMPOSIO_MANAGE_CONNECTIONS']);
    await prisma.appChatSignIn.updateMany({ where: { ownerId: sara, at: { gt: later(-MINUTE) } }, data: { at: later(-28 * MINUTE) } });
    const connection = await connected(sara, account('button5'));
    // One account near both steps, and one made ten minutes after the later step
    adapter.listAccounts.mockResolvedValue([
      { id: account('first5'), createdAt: Date.now() - 29 * MINUTE },
      { id: account('late5'), createdAt: Date.now() - 18 * MINUTE },
    ]);
    expect(await disconnect(sara, connection.id)).toBe(204);
    expect(adapter.endConnectedAccount.mock.calls.map(([id]) => id).sort()).toEqual([account('button5'), account('first5')].sort());
    expect(await prisma.appAccountSearch.findMany()).toMatchObject([{ ownerId: sara, toolkit: APP, stopped: 'needs_person', lastError: expect.stringContaining(account('late5')) }]);
    expect(await prisma.appChatSignIn.count({ where: { ownerId: sara } })).toBe(2);
  });

  it('notes every sign-in step of one batch, so a late second account is not lost', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    await noteChatSignIn(sara, APP, ['COMPOSIO_MANAGE_CONNECTIONS', 'TRACKER_LIST', 'composio_manage_connections']);
    expect(await prisma.appChatSignIn.count({ where: { ownerId: sara } })).toBe(2);
    await prisma.appChatSignIn.updateMany({ where: { ownerId: sara }, data: { at: later(-30 * MINUTE) } });
    const connection = await connected(sara, account('button6'));
    adapter.listAccounts.mockResolvedValue([
      { id: account('first6'), createdAt: Date.now() - 30 * MINUTE },
      { id: account('late6'), createdAt: Date.now() - 10 * MINUTE },
    ]);
    expect(await disconnect(sara, connection.id)).toBe(204);
    expect(adapter.endConnectedAccount.mock.calls.map(([id]) => id).sort()).toEqual([account('button6'), account('first6')].sort());
    expect(await prisma.appAccountSearch.findMany()).toMatchObject([{ stopped: 'needs_person', lastError: expect.stringContaining(account('late6')) }]);
  });

  it('leaves an account made near a step of this server and one of another for a person', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    await noteChatSignIn(sara, APP, ['COMPOSIO_MANAGE_CONNECTIONS']);
    await prisma.appChatSignIn.updateMany({ where: { ownerId: sara }, data: { at: later(-30 * MINUTE) } });
    await prisma.appChatSignIn.create({ data: { ownerId: sara, toolkit: APP, madeBy: ELSEWHERE, at: later(-29 * MINUTE) } });
    const connection = await connected(sara, account('button7'));
    adapter.listAccounts.mockResolvedValue([{ id: account('either7'), createdAt: Date.now() - 30 * MINUTE }]);
    expect(await disconnect(sara, connection.id)).toBe(204);
    await runAccountRemovals(later(48 * HOUR));
    expect(adapter.endConnectedAccount.mock.calls).toEqual([[account('button7')]]);
    expect(await prisma.appAccountSearch.findMany()).toMatchObject([{ stopped: 'other_server', lastError: expect.stringContaining(account('either7')) }]);
    expect(await prisma.appChatSignIn.count({ where: { ownerId: sara, madeBy: HERE } })).toBe(1);
    expect(reports('account-search')).toBe(1);
  });

  it('counts one sign-in once when the list names it twice, so the other step still waits for its own', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    await noteChatSignIn(sara, APP, ['COMPOSIO_MANAGE_CONNECTIONS']);
    await prisma.appChatSignIn.updateMany({ where: { ownerId: sara }, data: { at: later(-30 * MINUTE) } });
    await prisma.appChatSignIn.create({ data: { ownerId: sara, toolkit: APP, madeBy: HERE, at: later(-18 * MINUTE) } });
    const connection = await connected(sara, account('button10'));
    const early = { id: account('early10'), createdAt: Date.now() - 29 * MINUTE };
    adapter.listAccounts.mockResolvedValue([early, early, { id: account('late10'), createdAt: Date.now() - 6 * MINUTE }]);
    expect(await disconnect(sara, connection.id)).toBe(204);
    expect(adapter.endConnectedAccount.mock.calls.map(([id]) => id).sort()).toEqual([account('button10'), account('early10')].sort());
    expect(await prisma.appAccountSearch.findMany()).toMatchObject([{ stopped: 'needs_person', lastError: expect.stringContaining(account('late10')) }]);
    expect(await prisma.appChatSignIn.count({ where: { ownerId: sara } })).toBe(2);
  });

  it('takes two sign-ins made at the same moment as two, one for each step', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    await noteChatSignIn(sara, APP, ['COMPOSIO_MANAGE_CONNECTIONS', 'COMPOSIO_MANAGE_CONNECTIONS']);
    await prisma.appChatSignIn.updateMany({ where: { ownerId: sara }, data: { at: later(-30 * MINUTE) } });
    const connection = await connected(sara, account('button11'));
    const at = Date.now() - 29 * MINUTE;
    adapter.listAccounts.mockResolvedValue([{ id: account('one11'), createdAt: at }, { id: account('two11'), createdAt: at }]);
    expect(await disconnect(sara, connection.id)).toBe(204);
    expect(adapter.endConnectedAccount.mock.calls.map(([id]) => id).sort()).toEqual([account('button11'), account('one11'), account('two11')].sort());
    expect(await prisma.appAccountSearch.count()).toBe(0);
  });

  it('leaves a sign-in listed with two different times for a person', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    await noteChatSignIn(sara, APP, ['COMPOSIO_MANAGE_CONNECTIONS']);
    await prisma.appChatSignIn.updateMany({ where: { ownerId: sara }, data: { at: later(-30 * MINUTE) } });
    const connection = await connected(sara, account('button12'));
    adapter.listAccounts.mockResolvedValue([{ id: account('odd12'), createdAt: Date.now() - 29 * MINUTE }, { id: account('odd12'), createdAt: Date.now() - 90 * MINUTE }]);
    expect(await disconnect(sara, connection.id)).toBe(204);
    expect(adapter.endConnectedAccount.mock.calls).toEqual([[account('button12')]]);
    expect(await prisma.appAccountSearch.findMany()).toMatchObject([{ stopped: 'needs_person', lastError: expect.stringContaining(account('odd12')) }]);
  });

  it('keeps a recent step that got no account, and reports one made after the disconnect at the next one', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    await noteChatSignIn(sara, APP, ['COMPOSIO_MANAGE_CONNECTIONS']);
    await prisma.appChatSignIn.updateMany({ where: { ownerId: sara }, data: { at: later(-10 * MINUTE) } });
    await prisma.appChatSignIn.create({ data: { ownerId: sara, toolkit: APP, madeBy: HERE, at: later(-48 * HOUR) } });
    const connection = await connected(sara, account('button8'));
    expect(await disconnect(sara, connection.id)).toBe(204);
    // The old one is forgotten, the recent one is still waited for
    expect(await prisma.appChatSignIn.count({ where: { ownerId: sara } })).toBe(1);
    expect(await prisma.appAccountSearch.count()).toBe(0);
    expect(reports('account-search')).toBe(0);

    adapter.listAccounts.mockResolvedValue([{ id: account('after8'), createdAt: Date.now() }]);
    const again = await connected(sara, account('button9'));
    expect(await disconnect(sara, again.id)).toBe(204);
    expect(adapter.endConnectedAccount.mock.calls.map(([id]) => id)).not.toContain(account('after8'));
    expect(await prisma.appAccountSearch.findMany()).toMatchObject([{ stopped: 'needs_person', lastError: expect.stringContaining(account('after8')) }]);
    expect(reports('account-search')).toBe(1);
  });

  it('keeps what was made under another address on the books, and says so once', async () => {
    const adapter = fake();
    setAdapterForTests(adapter);
    await noteChatSignIn(sara, APP, ['COMPOSIO_MANAGE_CONNECTIONS']);
    const connection = await connected(sara, account('far'));
    // The server's address changes
    process.env.NEXT_PUBLIC_API_URL = ELSEWHERE;
    adapter.listAccounts.mockResolvedValue([{ id: account('chat2'), createdAt: Date.now() }, { id: account('old2'), createdAt: Date.now() - 2 * HOUR }]);
    expect(await disconnect(sara, connection.id)).toBe(204);
    await runAccountRemovals(later(48 * HOUR));
    expect(adapter.endConnectedAccount).not.toHaveBeenCalled();
    expect(await queued()).toMatchObject([{ providerAccountId: account('far'), madeBy: HERE, stopped: 'other_server' }]);
    expect(await prisma.appAccountSearch.findMany()).toMatchObject([{ ownerId: sara, toolkit: APP, stopped: 'other_server' }]);
    expect(await prisma.appChatSignIn.count({ where: { ownerId: sara, madeBy: HERE } })).toBe(1);

    // Looked at again at the next disconnect, and not reported a second time
    const again = await connected(sara, account('far2'));
    expect(await disconnect(sara, again.id)).toBe(204);
    expect(reports('account-search')).toBe(1);
    expect(await prisma.appAccountSearch.count()).toBe(1);
  });

  it('looks only at what was there at the disconnect, however late the look is made', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const adapter = fake();
    setAdapterForTests(adapter);
    const connection = await connected(sara, account('gone1'));
    adapter.listAccounts.mockRejectedValueOnce(new Error('fetch failed'));
    expect(await disconnect(sara, connection.id)).toBe(204);

    // Signed in again, inside a chat, before the look could be made
    await noteChatSignIn(sara, APP, ['COMPOSIO_MANAGE_CONNECTIONS']);
    adapter.listAccounts.mockResolvedValue([
      { id: account('since'), createdAt: Date.now() + 50 },
      { id: account('earlier1'), createdAt: Date.now() - 2 * HOUR },
    ]);
    await runAccountRemovals(later(HOUR));
    expect(adapter.endConnectedAccount.mock.calls).toEqual([[account('gone1')], [account('earlier1')]]);
    expect(await prisma.appAccountSearch.count()).toBe(0);
    expect(await prisma.appChatSignIn.count({ where: { ownerId: sara } })).toBe(1);
  });

  it('looks up to the last disconnect when a second one lands while a look is pending', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const adapter = fake();
    setAdapterForTests(adapter);
    adapter.listAccounts.mockRejectedValue(new Error('fetch failed'));
    const first = await connected(sara, account('one'));
    expect(await disconnect(sara, first.id)).toBe(204);
    const second = await connected(sara, account('two'));
    await noteChatSignIn(sara, APP, ['COMPOSIO_MANAGE_CONNECTIONS']);
    const between = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await disconnect(sara, second.id)).toBe(204);

    adapter.listAccounts.mockResolvedValue([{ id: account('between'), createdAt: between }]);
    await runAccountRemovals(later(HOUR));
    expect(adapter.endConnectedAccount.mock.calls.map(([id]) => id)).toContain(account('between'));
    expect(await prisma.appAccountSearch.count()).toBe(0);
  });

  it('removes nothing that a connect under way is about to name', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const adapter = fake();
    setAdapterForTests(adapter);
    await saveReadyMadeApps({ apps: { [APP]: { name: 'Tracker', authConfigId: 'ac_1', enabled: true } } }, sara);
    const earlier = await connected(sara, account('earlier2'));
    adapter.listAccounts.mockRejectedValueOnce(new Error('fetch failed'));
    expect(await disconnect(sara, earlier.id)).toBe(204);

    // The account is made at the company, and the row naming it is not saved yet
    let release = () => undefined as void;
    let reached = () => undefined as void;
    const holding = new Promise<void>((resolve) => (release = resolve));
    const there = new Promise<void>((resolve) => (reached = resolve));
    adapter.appLink.mockImplementationOnce(async () => {
      reached();
      await holding;
      return { url: `https://mcp.example/${tag}/mcp` };
    });
    const connecting = connectReadyMade(sara, APP, 'https://game.example/return');
    await there;
    // The company's clock is behind: the new account seems to have been there before the disconnect
    adapter.listAccounts.mockResolvedValue([{ id: account('new1'), createdAt: Date.now() - 2 * HOUR }]);
    const looking = runAccountRemovals(later(HOUR));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(adapter.endConnectedAccount.mock.calls).toEqual([[account('earlier2')]]);
    release();
    await Promise.all([connecting, looking]);
    expect(adapter.endConnectedAccount.mock.calls).toEqual([[account('earlier2')]]);
    expect(await queued()).toEqual([]);
    expect(await prisma.appConnection.findFirstOrThrow({ where: { ownerId: sara } })).toMatchObject({ providerAccountId: account('new1') });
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
  const heldOpen = async (inside: (tx: Prisma.TransactionClient) => Promise<unknown>, meanwhile: () => Promise<unknown>, after?: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
    let release = () => undefined as void;
    let reached = () => undefined as void;
    const holding = new Promise<void>((resolve) => (release = resolve));
    const there = new Promise<void>((resolve) => (reached = resolve));
    const first = prisma.$transaction(async (tx) => {
      await inside(tx);
      reached();
      await holding;
      await after?.(tx);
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

  it.each(['universe-computer', 'universe-brick-team'])('saves and re-arms a card of Universe’s own (%s), which has no App row', async (ref) => {
    setAdapterForTests(null);
    const { botId } = await onASpareBrick(`own${randomUUID().slice(0, 4)}`);
    const { action } = await createRequest(botId, asked(ref, 'to the computer'));
    expect(action).toMatchObject({ status: 'waiting', connectionRef: ref });
    await decide(botId, action.id, { actorKey: `sara-${tag}`, revision: 1, decision: 'approve' });
    const started = await claim(botId, action.id);
    if (!started.claimed) throw new Error('not claimed');
    await finishAttempt(botId, action.id, { attemptId: started.attemptId, outcome: 'notSent' });
    expect(await readRequest(botId, action.id)).toMatchObject({ status: 'approved', closedReason: null });
  });

  it('still refuses a card naming an id that is neither an App row nor one of Universe’s own', async () => {
    setAdapterForTests(null);
    const { botId } = await onASpareBrick(`odd${randomUUID().slice(0, 4)}`);
    await expect(createRequest(botId, asked('universe-something', 'no such thing'))).rejects.toMatchObject({ status: 409, code: 'connection_gone' });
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

  // Deleting a Brick holds the Brick's row first, and then the rows under it go
  const whileBrickIsDeleted = async (botId: string, meanwhile: () => Promise<unknown>) => {
    const result = await heldOpen((tx) => tx.$queryRaw`SELECT "id" FROM "bots" WHERE "id" = ${botId} FOR UPDATE`, meanwhile, (tx) => tx.bot.delete({ where: { id: botId } }));
    expect(await prisma.bot.count({ where: { id: botId } })).toBe(0);
    return result;
  };

  // A goal is a row under the Brick that taking an App away also holds
  const aGoal = (botId: string) =>
    prisma.brickItem.create({ data: { ownerId: sara, botId, kind: 'goal', words: 'Sell the car', outcome: 'Sold', cadence: { type: 'none' }, timeZone: 'Asia/Kuwait' } });

  const onASpareBrick = async (name: string) => {
    const botId = (await createBrick({ ownerId: sara, name })).id;
    await aGoal(botId);
    const connection = await connected(sara, account(name));
    const grant = (await grantToBrick(sara, connection.id, botId))!;
    return { botId, connection, grant };
  };

  it('saves a card and deletes its Brick at the same moment without either failing on the other', async () => {
    setAdapterForTests(null);
    const { botId, grant } = await onASpareBrick('saved');
    const result = await whileBrickIsDeleted(botId, () => createRequest(botId, asked(grant.id, 'at the same moment')));
    expect(result.error).toMatchObject({ code: 'connection_gone' });
  });

  it('records an unsent run and deletes its Brick at the same moment without either failing on the other', async () => {
    setAdapterForTests(null);
    const { botId, grant } = await onASpareBrick('unsent');
    const { action } = await createRequest(botId, asked(grant.id, 'on its way'));
    await decide(botId, action.id, { actorKey: `sara-${tag}`, revision: 1, decision: 'approve' });
    const started = await claim(botId, action.id);
    if (!started.claimed) throw new Error('not claimed');
    const result = await whileBrickIsDeleted(botId, () => finishAttempt(botId, action.id, { attemptId: started.attemptId, outcome: 'notSent' }));
    // The run went with the Brick
    expect(result.error).toMatchObject({ status: 409, code: 'not_running' });
  });

  it.each([
    ['takes an App off a Brick', (connectionId: string, botId: string) => removeGrant(sara, connectionId, botId)],
    ['disconnects', (connectionId: string) => disconnectConnection(sara, connectionId)],
  ])('%s and deletes the Brick at the same moment without either failing on the other', async (_what, act) => {
    setAdapterForTests(null);
    const { botId, connection, grant } = await onASpareBrick(`both${randomUUID().slice(0, 4)}`);
    await card(botId, grant.id, 'still waiting');
    const result = await whileBrickIsDeleted(botId, () => act(connection.id, botId));
    expect(result.error).toBeNull();
  });

  it('removes an App on the Brick’s own page and deletes the Brick at the same moment without either failing on the other', async () => {
    setAdapterForTests(null);
    const { botId, grant } = await onASpareBrick('page');
    mockUser.current = { id: sara };
    const result = await whileBrickIsDeleted(botId, async () => {
      const request = new NextRequest(`http://localhost/api/bots/${botId}/mcp-servers/${grant.id}`, { method: 'DELETE' });
      return (await removeFromBrick(request, { params: Promise.resolve({ id: botId, serverId: grant.id }) })).status;
    });
    expect(result).toEqual({ value: 204, error: null });
  });

  it('takes a lend back and deletes a Brick that used it at the same moment without either failing on the other', async () => {
    setAdapterForTests(null);
    const universe = await prisma.universe.create({ data: { slug: `lent-${tag}`, name: 'Lent', ownerId: sara } });
    try {
      const world = await prisma.world.create({ data: { universeId: universe.id, slug: 'hq', name: 'HQ' } });
      const room = await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby' } });
      const botId = (await prisma.bot.create({ data: { roomId: room.id, name: 'Guide', createdById: sara, behaviorConfig: {} } })).id;
      await aGoal(botId);
      const connection = await createConnection(sara, { name: 'Search', serverUrl: `https://search-${tag}.example/mcp`, authType: 'bearer', authConfig: 'secret', source: 'link' });
      await prisma.appLend.create({ data: { connectionId: connection.id, universeId: universe.id, lentById: sara } });
      await prisma.botMcpServer.create({ data: { botId, connectionId: connection.id, name: 'Tracker', serverUrl: '', authType: 'none', connectedById: sara } });
      const result = await whileBrickIsDeleted(botId, () => takeBack(sara, connection.id, universe.id));
      expect(result).toEqual({ value: true, error: null });
    } finally {
      await prisma.universe.delete({ where: { id: universe.id } });
    }
  });
});

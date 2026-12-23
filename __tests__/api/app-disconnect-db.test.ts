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
import { prisma } from '@/lib/db';
import { setAdapterForTests, type ReadyMadeAdapter } from '@/lib/app-adapter';
import { runAccountRemovals } from '@/lib/app-account-removal';
import { createConnection, grantToBrick, removeGrant } from '@/lib/app-connections';
import { connectReadyMade } from '@/lib/app-adapter/ready-made';
import { saveReadyMadeApps, forgetOverrides } from '@/lib/app-adapter/settings';
import { createRequest, readRequest } from '@/lib/bot-actions';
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

const fake = () => {
  let started = 0;
  const adapter = {
    startConnect: jest.fn(async () => ({ redirectUrl: 'https://connect.example/sign-in', providerAccountId: account(`new${++started}`), expiresAt: null })),
    connectionStatus: jest.fn(async (): Promise<'active' | 'pending' | 'failed'> => 'active'),
    appLink: jest.fn(async () => ({ url: `https://mcp.example/${tag}/mcp` })),
    callLink: jest.fn(async () => ({ status: 200, contentType: null, sessionId: null, body: '' })),
    use: jest.fn(async () => ({ ok: true, data: null, error: null, providerCallId: null })),
    endConnectedAccount: jest.fn(async (_providerAccountId: string): Promise<boolean> => true),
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

const queued = () => prisma.appAccountRemoval.findMany({ where: { providerAccountId: { endsWith: tag } }, orderBy: { providerAccountId: 'asc' } });

/** A card with a message on it, made the way the bot server makes one, and the remembered approval that came with it. */
async function card(botId: string, serverId: string, text: string) {
  const base = { requesterKey: `sara-${tag}`, conversationKey: 'dm', connectionRef: serverId, toolName: 'send_message', heading: 'changesThings' as const, toolFingerprint: 'fp', policyRevision: 1 };
  const { action } = await createRequest(botId, { ...base, proposalKey: `p-${randomUUID()}`, arguments: { to: '+96550000000', text }, rememberScope: { fixed: { to: '+96550000000' }, varies: ['text'] } });
  const grant = await prisma.botActionGrant.create({
    data: { ...base, botId, fromRequestId: action.id, scope: { fixed: { to: '+96550000000' }, varies: ['text'] }, idleMinutes: 60, idleExpiresAt: later(60 * MINUTE), absoluteExpiresAt: later(8 * 60 * MINUTE) },
  });
  return { id: action.id, botId, grantId: grant.id };
}

run('disconnecting an App removes what is stored for it, in a real database', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
    const person = (name: string) => prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
    sara = (await person('sara')).id;
    omar = (await person('omar')).id;
    saraBrick = (await createBrick({ ownerId: sara, name: 'Brick' })).id;
    saraStudio = (await createBrick({ ownerId: sara, name: 'Studio Brick' })).id;
  });

  // The timer's work is every account that is due, so what other suites left written down is cleared first
  beforeEach(() => prisma.appAccountRemoval.deleteMany({}));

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
    await prisma.appSetting.deleteMany({ where: { key: 'ready-made-apps' } });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: [sara, omar] } } });
    if (keyBefore === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = keyBefore;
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
    expect(Sentry.captureException).toHaveBeenCalledTimes(9);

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

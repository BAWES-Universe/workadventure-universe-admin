/** A throwaway migrated database and a fake provider. No call is made to an App. */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { createConnection, disconnect } from '@/lib/app-connections';
import { createComposioAdapter } from '@/lib/app-adapter/composio';
import { setAdapterForTests } from '@/lib/app-adapter';
import { lockReadyMadeApp, retryDisconnectedSignIns } from '@/lib/disconnected-sign-ins';
import { prisma } from '@/lib/db';
import { DELETE } from '@/app/api/me/apps/[connectionId]/route';

const mockUser = { id: '' };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser) }));
// Interleave a completed reconnect between the initial read and the real lease, without sleeps.
const mockBeforeLease = jest.fn();
jest.mock('@/lib/mcp/oauth-refresh', () => {
  const real = jest.requireActual('@/lib/mcp/oauth-refresh');
  return { ...real, holdRefreshLease: async (id: string) => {
    await mockBeforeLease(id);
    return real.holdRefreshLease(id);
  } };
});
const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('Disconnect on a ready-made App', () => {
  const origin = 'https://disconnect.example.test';
  const previous = process.env.NEXT_PUBLIC_API_URL;
  const fetchImpl = jest.fn();
  const adapter = createComposioAdapter({ apiKey: 'test', authConfigFor: async () => null, fetchImpl });
  const later = () => new Date(Date.now() + 90_000);
  const make = (providerAccountId: string | null, providerToolkit = 'calendar') => createConnection(mockUser.id, {
    name: 'Calendar', serverUrl: 'https://link.example.test', source: 'ready_made', authType: 'none', providerToolkit, providerAccountId,
  });
  const pending = (connectionId: string) => prisma.disconnectedAppSignIn.findUnique({ where: { connectionId } });

  beforeEach(async () => {
    process.env.NEXT_PUBLIC_API_URL = origin;
    fetchImpl.mockReset().mockResolvedValue({ ok: true, status: 204 });
    setAdapterForTests(adapter);
    mockUser.id = (await prisma.user.create({ data: { uuid: randomUUID() } })).id;
  });

  afterAll(async () => { await prisma.$disconnect(); });

  afterEach(async () => {
    setAdapterForTests(undefined);
    if (previous === undefined) delete process.env.NEXT_PUBLIC_API_URL;
    else process.env.NEXT_PUBLIC_API_URL = previous;
    await prisma.disconnectedAppSignIn.deleteMany({ where: { ownerId: mockUser.id } });
    await prisma.user.deleteMany({ where: { id: mockUser.id } });
  });

  it('takes back just the named sign-in, once, on the owner’s DELETE', async () => {
    const { id } = await make('saved/key');
    expect(await disconnect(randomUUID(), id)).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    const response = await DELETE(new NextRequest(`http://localhost/api/me/apps/${id}`, { method: 'DELETE' }), { params: Promise.resolve({ connectionId: id }) });
    expect(response.status).toBe(204);
    expect(await disconnect(mockUser.id, id)).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(expect.stringMatching(/\/connected_accounts\/saved%2Fkey$/), expect.objectContaining({ method: 'DELETE', redirect: 'error' }));
    expect(await pending(id)).toBeNull();
  });

  it('leaves a sign-in named elsewhere and removes it only at the last disconnect', async () => {
    const first = await make('both');
    const second = await make('both', 'tasks');
    await disconnect(mockUser.id, first.id);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await pending(first.id)).toBeNull();
    await disconnect(mockUser.id, second.id);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does not schedule an App with no sign-in, a replacement or a deleted person', async () => {
    const first = await make(null);
    await disconnect(mockUser.id, first.id);
    const old = await make('old');
    await prisma.appConnection.update({ where: { id: old.id }, data: { providerAccountId: 'new' } });
    await prisma.user.delete({ where: { id: mockUser.id } });
    expect(await pending(first.id)).toBeNull();
    expect(await pending(old.id)).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('finishes locally on failure, waits for the retry and accepts already gone', async () => {
    const { id } = await make('saved');
    fetchImpl.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({ ok: false, status: 404 });
    expect(await disconnect(mockUser.id, id)).toBe(true);
    expect(await prisma.appConnection.findUnique({ where: { id } })).toBeNull();
    expect((await pending(id))?.attempts).toBe(1);
    await retryDisconnectedSignIns();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await Promise.all([retryDisconnectedSignIns(later()), retryDisconnectedSignIns(later())]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(await pending(id)).toBeNull();
  });

  it('retries an unavailable provider only on the originating server', async () => {
    const { id } = await make('saved');
    setAdapterForTests(null);
    await disconnect(mockUser.id, id);
    process.env.NEXT_PUBLIC_API_URL = 'https://another.example.test';
    setAdapterForTests(adapter);
    await retryDisconnectedSignIns(later());
    expect(fetchImpl).not.toHaveBeenCalled();
    process.env.NEXT_PUBLIC_API_URL = origin;
    await retryDisconnectedSignIns(later());
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await pending(id)).toBeNull();
  });

  it('keeps an earlier sign-in with no known originating server for review', async () => {
    const { id } = await make('saved');
    await prisma.appConnection.update({ where: { id }, data: { signInOrigin: null } });
    await disconnect(mockUser.id, id);
    await retryDisconnectedSignIns(later());
    expect(await pending(id)).toMatchObject({ origin: null, nextAttempt: null });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('leaves a replacement that finished while the disconnect was waiting', async () => {
    const { id } = await make('old');
    mockBeforeLease.mockImplementationOnce(() => prisma.appConnection.update({ where: { id }, data: { providerAccountId: 'new', reconnectedAt: new Date() } }));
    expect(await disconnect(mockUser.id, id)).toBe(false);
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id } })).providerAccountId).toBe('new');
    expect(await pending(id)).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([401, 403, 429])('retries a %i when it becomes due', async (status) => {
    const { id } = await make('saved');
    fetchImpl.mockResolvedValueOnce({ ok: false, status });
    await disconnect(mockUser.id, id);
    expect((await pending(id))?.attempts).toBe(1);
    await retryDisconnectedSignIns(later());
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(await pending(id)).toBeNull();
  });

  it('leaves a malformed request for review without repeating it', async () => {
    const { id } = await make('saved');
    fetchImpl.mockResolvedValueOnce({ ok: false, status: 400 });
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await disconnect(mockUser.id, id)).toBe(true);
      await retryDisconnectedSignIns(later());
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(await pending(id)).toMatchObject({ attempts: 1, nextAttempt: null });
      expect(log).toHaveBeenCalledWith('[Apps] A disconnected sign-in needs attention.');
    } finally {
      log.mockRestore();
    }
  });

  it('waits for a reconnect in progress and keeps its sign-in', async () => {
    const { id } = await make('saved');
    fetchImpl.mockResolvedValueOnce({ ok: false, status: 503 });
    await disconnect(mockUser.id, id);
    let sweep: Promise<void> | undefined;
    await prisma.$transaction(async (tx) => {
      await lockReadyMadeApp(tx, mockUser.id, 'calendar');
      sweep = retryDisconnectedSignIns(later());
      await createConnection(mockUser.id, {
        name: 'Calendar', serverUrl: 'https://link.example.test', source: 'ready_made', authType: 'none', providerToolkit: 'calendar', providerAccountId: 'saved',
      }, tx);
    });
    await sweep;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await pending(id)).toBeNull();
  });
});

/**
 * A player's chat ID (Matrix user ID) is only saved once the game has checked it with the Matrix server:
 * - PUT /api/members/:id/chatId saves it for that account and takes it off any other account;
 * - GET /api/room/access never saves the chat ID it is given (the browser could claim anyone's).
 */
import { NextRequest } from 'next/server';

jest.mock('@/lib/db', () => ({
  prisma: {
    user: { findFirst: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
    world: { findFirst: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock('@/lib/oidc', () => ({ authenticateRequest: jest.fn() }));
jest.mock('@/lib/discord', () => ({ notifyRoomAccess: jest.fn() }));

import { prisma } from '@/lib/db';
import { authenticateRequest } from '@/lib/oidc';
import { PUT } from '@/app/api/members/[memberUUID]/chatId/route';
import { signChatLink } from '@/lib/chat-link-proof';
import { GET as roomAccess } from '@/app/api/room/access/route';

const db = prisma as unknown as {
  user: Record<string, jest.Mock>;
  world: Record<string, jest.Mock>;
  $transaction: jest.Mock;
};
// What the route's transaction callback is handed: the same user mocks, a lock statement, and the account's link as it is when the lock is held.
const tx = { user: undefined as unknown as Record<string, jest.Mock>, $executeRaw: jest.fn(), $queryRaw: jest.fn() };
const authenticate = authenticateRequest as unknown as jest.Mock;

const ALICE = {
  id: 'id-alice',
  uuid: 'alice@example.test',
  email: 'alice@example.test',
  name: 'Alice',
  matrixChatId: null,
  isGuest: false,
};

function putChatId(identifier: string, body: unknown, authorized = true, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...extra };
  if (authorized) headers.Authorization = process.env.ADMIN_API_TOKEN as string;
  return PUT(
    new NextRequest(`http://localhost:3333/api/members/${encodeURIComponent(identifier)}/chatId`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ memberUUID: encodeURIComponent(identifier) }) }
  );
}

function roomAccessRequest(query: Record<string, string>) {
  const url = new URL('http://localhost:3333/api/room/access');
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return new NextRequest(url, { headers: { Authorization: process.env.ADMIN_API_TOKEN as string } });
}

beforeEach(() => {
  jest.clearAllMocks();
  tx.user = db.user;
  tx.$executeRaw.mockResolvedValue(1);
  tx.$queryRaw.mockResolvedValue([{ matrix_chat_id: null }]);
  db.user.findUnique.mockResolvedValue(ALICE);
  db.$transaction.mockImplementation((work: (t: typeof tx) => Promise<unknown>) => work(tx));
  db.user.updateMany.mockResolvedValue({ count: 0 });
  db.user.count.mockResolvedValue(0);
  db.user.update.mockImplementation(({ data }: { data: object }) => Promise.resolve({ ...ALICE, ...data }));
});

describe('PUT /api/members/:id/chatId', () => {
  it('saves the chat ID on the account and takes it off any other account, in one transaction', async () => {
    db.user.findMany.mockResolvedValue([ALICE]);

    const response = await putChatId(ALICE.email, { chatId: '@alice:matrix.example.test' });

    expect(response.status).toBe(200);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    // The Matrix id is locked (transaction-scoped advisory lock) before any other holder is looked for.
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(String(tx.$executeRaw.mock.calls[0][0])).toContain('pg_advisory_xact_lock');
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.user.updateMany.mock.invocationCallOrder[0]);
    expect(db.user.updateMany).toHaveBeenCalledWith({
      where: { matrixChatId: '@alice:matrix.example.test', id: { not: 'id-alice' } },
      data: { matrixChatId: null, matrixChatVerifiedAt: null, matrixChatVerifiedId: null },
    });
    expect(db.user.update).toHaveBeenCalledWith({
      where: { id: 'id-alice' },
      data: { matrixChatId: '@alice:matrix.example.test', matrixChatVerifiedAt: null, matrixChatVerifiedId: null },
    });
  });

  it('stamps the link only for a request signed with the shared secret, and says so', async () => {
    db.user.findMany.mockResolvedValue([ALICE]);
    process.env.CHAT_LINK_PROOF_SECRET = 'a-shared-secret-of-at-least-32-chars!!';
    const issuedAt = String(Math.floor(Date.now() / 1000));
    const chatId = '@alice:matrix.example.test';
    const signature = signChatLink(process.env.CHAT_LINK_PROOF_SECRET, ALICE.email, chatId, issuedAt);
    try {
      const response = await putChatId(ALICE.email, { chatId }, true, { 'x-chat-link-issued-at': issuedAt, 'x-chat-link-signature': signature });
      expect(await response.json()).toEqual({ success: true, verified: true });
      expect(db.user.update).toHaveBeenCalledWith({ where: { id: 'id-alice' }, data: { matrixChatId: chatId, matrixChatVerifiedAt: expect.any(Date), matrixChatVerifiedId: chatId } });

      db.user.update.mockClear();
      const forged = await putChatId(ALICE.email, { chatId }, true, { 'x-chat-link-issued-at': issuedAt, 'x-chat-link-signature': signature.replace(/^./, signature[0] === 'a' ? 'b' : 'a') });
      expect(await forged.json()).toEqual({ success: true, verified: false });
      expect(db.user.update).toHaveBeenCalledWith({ where: { id: 'id-alice' }, data: { matrixChatId: chatId, matrixChatVerifiedAt: null, matrixChatVerifiedId: null } });
    } finally {
      delete process.env.CHAT_LINK_PROOF_SECRET;
    }
  });

  it('answers 409 and saves nothing when an unsigned request names an id another account has had checked', async () => {
    db.user.findMany.mockResolvedValue([ALICE]);
    db.user.count.mockResolvedValue(1);

    const response = await putChatId(ALICE.email, { chatId: '@bob:matrix.example.test' });

    expect(response.status).toBe(409);
    expect(db.user.count).toHaveBeenCalledWith({ where: { matrixChatId: '@bob:matrix.example.test', id: { not: 'id-alice' }, matrixChatVerifiedAt: { not: null }, matrixChatVerifiedId: '@bob:matrix.example.test' } });
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('does not ask about checked holders for a signed request, which moves the link', async () => {
    db.user.findMany.mockResolvedValue([ALICE]);
    db.user.count.mockResolvedValue(1);
    process.env.CHAT_LINK_PROOF_SECRET = 'a-shared-secret-of-at-least-32-chars!!';
    const issuedAt = String(Math.floor(Date.now() / 1000));
    const chatId = '@bob:matrix.example.test';
    try {
      const response = await putChatId(ALICE.email, { chatId }, true, { 'x-chat-link-issued-at': issuedAt, 'x-chat-link-signature': signChatLink(process.env.CHAT_LINK_PROOF_SECRET, ALICE.email, chatId, issuedAt) });
      expect(response.status).toBe(200);
      expect(db.user.count).not.toHaveBeenCalled();
      expect(db.user.updateMany).toHaveBeenCalled();
    } finally {
      delete process.env.CHAT_LINK_PROOF_SECRET;
    }
  });

  it('locks the new id and the id the account holds now, in sorted order whichever way the swap goes', async () => {
    const locks = async (current: string, next: string) => {
      tx.$executeRaw.mockClear();
      db.user.findMany.mockResolvedValue([{ ...ALICE, matrixChatId: current }]);
      tx.$queryRaw.mockResolvedValue([{ matrix_chat_id: current }]);
      await putChatId(ALICE.email, { chatId: next });
      return tx.$executeRaw.mock.calls.map((call) => call[1]);
    };
    expect(await locks('@y:matrix.example.test', '@x:matrix.example.test')).toEqual(['@x:matrix.example.test', '@y:matrix.example.test']);
    expect(await locks('@x:matrix.example.test', '@y:matrix.example.test')).toEqual(['@x:matrix.example.test', '@y:matrix.example.test']);
    expect(await locks('@x:matrix.example.test', '@x:matrix.example.test')).toEqual(['@x:matrix.example.test']);
  });

  it('reads the account row FOR UPDATE after the locks, and starts again with a fresh look when the account moved meanwhile', async () => {
    db.user.findMany.mockResolvedValue([ALICE]);
    // First look says the account holds nothing; once its row is locked it holds @moved. The lock keys were taken for the wrong ids: end and retry.
    tx.$queryRaw.mockResolvedValueOnce([{ matrix_chat_id: '@moved:matrix.example.test' }]);
    db.user.findUnique.mockResolvedValueOnce({ ...ALICE, matrixChatId: '@moved:matrix.example.test' });
    tx.$queryRaw.mockResolvedValueOnce([{ matrix_chat_id: '@moved:matrix.example.test' }]);

    const response = await putChatId(ALICE.email, { chatId: '@alice:matrix.example.test' });

    expect(response.status).toBe(200);
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(String(tx.$queryRaw.mock.calls[0][0].join(' '))).toContain('FOR UPDATE');
    // Nothing was written by the first, stale try; the second took both ids it needed (sorted) and wrote once.
    expect(db.user.update).toHaveBeenCalledTimes(1);
    expect(db.user.update).toHaveBeenCalledWith({ where: { id: 'id-alice' }, data: { matrixChatId: '@alice:matrix.example.test', matrixChatVerifiedAt: null, matrixChatVerifiedId: null } });
  });

  it('retries a transaction Postgres aborted for a deadlock, a few times, and then answers 503 with a retry hint', async () => {
    db.user.findMany.mockResolvedValue([ALICE]);
    const deadlock = Object.assign(new Error('Transaction failed due to a write conflict or a deadlock. Please retry your transaction'), { code: 'P2034' });
    db.$transaction.mockRejectedValueOnce(deadlock);
    expect((await putChatId(ALICE.email, { chatId: '@alice:matrix.example.test' })).status).toBe(200);
    expect(db.$transaction).toHaveBeenCalledTimes(2);

    db.$transaction.mockReset();
    db.$transaction.mockRejectedValue(deadlock);
    const busy = await putChatId(ALICE.email, { chatId: '@alice:matrix.example.test' });
    expect(busy.status).toBe(503);
    expect(busy.headers.get('Retry-After')).toBe('1');
    expect(db.$transaction).toHaveBeenCalledTimes(4);
  });

  it('does not hide a failure that is not a deadlock', async () => {
    db.user.findMany.mockResolvedValue([ALICE]);
    db.$transaction.mockRejectedValueOnce(new Error('connection lost'));
    expect((await putChatId(ALICE.email, { chatId: '@alice:matrix.example.test' })).status).toBe(500);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it('leaves an existing stamp alone when an unsigned request repeats the id on file', async () => {
    db.user.findMany.mockResolvedValue([{ ...ALICE, matrixChatId: '@alice:matrix.example.test' }]);
    tx.$queryRaw.mockResolvedValue([{ matrix_chat_id: '@alice:matrix.example.test' }]);

    await putChatId(ALICE.email, { chatId: '@alice:matrix.example.test' });

    expect(db.user.update).toHaveBeenCalledWith({ where: { id: 'id-alice' }, data: { matrixChatId: '@alice:matrix.example.test' } });
  });

  it.each([
    ['alice'],
    ['@alice'],
    ['@:server'],
    ['@ali ce:server'],
    ['@alice:matrix.org:bogus'],
    ['@alice:matrix.org/path'],
    [`@alice:${'a'.repeat(260)}`],
    [42],
  ])(
    'refuses %p, which is not a Matrix user ID',
    async (chatId) => {
      db.user.findMany.mockResolvedValue([ALICE]);

      const response = await putChatId(ALICE.email, { chatId });

      expect(response.status).toBe(400);
      expect(db.$transaction).not.toHaveBeenCalled();
    }
  );

  it('needs the admin token', async () => {
    const response = await putChatId(ALICE.email, { chatId: '@alice:matrix.example.test' }, false);

    expect(response.status).toBe(401);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('answers 409 and saves nothing when the identifier names more than one account (one person\u2019s uuid is another\u2019s email)', async () => {
    db.user.findMany.mockResolvedValue([ALICE, { ...ALICE, id: 'id-bob', uuid: 'bob-uuid', email: ALICE.uuid }]);

    const response = await putChatId(ALICE.uuid, { chatId: '@alice:matrix.example.test' });

    expect(response.status).toBe(409);
    expect(db.user.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 2 }));
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.user.update).not.toHaveBeenCalled();
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown account', async () => {
    db.user.findMany.mockResolvedValue([]);

    const response = await putChatId('nobody@example.test', { chatId: '@nobody:matrix.example.test' });

    expect(response.status).toBe(404);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

describe('GET /api/room/access', () => {
  const query = {
    userIdentifier: ALICE.email,
    playUri: 'https://play.example.test/@/acme/office/lobby',
    accessToken: 'oidc-access-token',
    chatID: '@someone-else:matrix.example.test',
  };

  beforeEach(() => {
    authenticate.mockResolvedValue({ isAuthenticated: true, identifier: ALICE.uuid, email: ALICE.email, name: 'Alice' });
    // Stops right after the user is saved.
    db.world.findFirst.mockResolvedValue(null);
  });

  it('does not save the chat ID it is given on an existing account', async () => {
    db.user.findFirst.mockResolvedValue({ ...ALICE, matrixChatId: '@alice:matrix.example.test' });

    await roomAccess(roomAccessRequest(query));

    expect(db.user.update).toHaveBeenCalledTimes(1);
    expect(db.user.update.mock.calls[0][0].data).not.toHaveProperty('matrixChatId');
  });

  it('does not save the chat ID it is given on a new account', async () => {
    db.user.findFirst.mockResolvedValue(null);
    db.user.create.mockImplementation(({ data }: { data: object }) => Promise.resolve({ id: 'id-new', ...data }));

    await roomAccess(roomAccessRequest(query));

    expect(db.user.create).toHaveBeenCalledTimes(1);
    expect(db.user.create.mock.calls[0][0].data).not.toHaveProperty('matrixChatId');
  });
});

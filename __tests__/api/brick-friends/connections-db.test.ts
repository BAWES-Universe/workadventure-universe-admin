/** Run against a migrated throwaway Postgres with ROLES_DB_TEST=yes. */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { applyFriendAction, orderedPair } from '@/lib/friends';
import { changeConnection, FRIEND_WAIT_MS, listConnections } from '@/lib/brick-friends/connections';
import { setAdapterForTests, type ReadyMadeAdapter } from '@/lib/app-adapter';
import { GET, POST } from '@/app/api/brick-friends/route';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/push-messages', () => ({ notifyFriendRequest: jest.fn(), notifyFriendAccepted: jest.fn() }));
jest.mock('@/lib/woka-avatar', () => ({ wokaTexturesForMany: async () => new Map() }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const users: string[] = [];
const question = 'متى نلتقي للعشاء؟';

async function person(name: string) {
  const uuid = randomUUID();
  const user = await prisma.user.create({ data: { uuid, name, matrixChatId: `@p${uuid}:example.test` } });
  users.push(user.id);
  const bot = await prisma.bot.create({ data: { ownerId: user.id, name: 'Echo' } });
  await prisma.defaultBrick.create({ data: { userId: user.id, botId: bot.id } });
  return { ...user, brick: bot.id };
}

async function pair() {
  const a = await person('Noor');
  const b = await person('Dana');
  const friendship = await prisma.friendship.create({
    data: { ...orderedPair(a.id, b.id), status: 'accepted', acceptedAt: new Date(), requestedById: a.id },
  });
  return { a, b, friendship };
}

const invite = (friendUuid: string) => ({ action: 'request', friendUuid, question, requestKey: randomUUID() } as const);

async function connected() {
  const people = await pair();
  const { a, b } = people;
  const { id } = await changeConnection(a.id, invite(b.uuid));
  await changeConnection(b.id, { action: 'accept', id });
  return { ...people, id };
}

function http(data?: unknown, type = 'application/json') {
  return new NextRequest('https://example.test/api/brick-friends', data === undefined ? {} : {
    method: 'POST', body: JSON.stringify(data), headers: { 'content-type': type },
  });
}

run('friends’ Bricks', () => {
  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
  });

  it('accepts only a signed-in non-guest’s exact request, no actor fields or alternate content type', async () => {
    const { a, b } = await pair();
    const cmd = invite(b.uuid);
    const session = jest.mocked(getSessionUser);
    session.mockResolvedValue(null);
    expect((await POST(http(cmd))).status).toBe(401);
    session.mockResolvedValue({ ...a, isSuperAdmin: true, tags: [] });
    await prisma.user.update({ where: { id: a.id }, data: { isGuest: true } });
    expect((await GET(http())).status).toBe(403);
    await prisma.user.update({ where: { id: a.id }, data: { isGuest: false } });
    expect((await POST(http({ ...cmd, ownerId: b.id }))).status).toBe(400);
    expect((await POST(http(cmd, 'text/plain'))).status).toBe(415);
    for (const invalid of ['', ' leading', 'line\nbreak', 'a\u202eb', '👍'.repeat(301)]) {
      expect((await POST(http({ ...cmd, question: invalid }))).status).toBe(400);
    }
    const sent = await POST(http(cmd));
    expect(sent.status).toBe(200);
    const id = (await sent.json()).id;
    const read = await GET(http());
    expect(read.headers.get('Cache-Control')).toContain('no-store');
    expect((await read.json()).connections).toMatchObject([{ id, question, status: 'outgoing' }]);
    session.mockResolvedValue({ ...b, isSuperAdmin: false, tags: [] });
    expect((await GET(http())).status).toBe(200);
    expect((await POST(http({ action: 'accept', id }))).status).toBe(200);
    expect((await listConnections(a.id)).connections).toMatchObject([{ id, status: 'connected' }]);
  });

  it('rejects a stranger, self, borrowed or disabled Bricks, wrong endpoint and wrong participant', async () => {
    const { a, b } = await pair();
    const stranger = await person('Mira');
    await expect(changeConnection(a.id, invite(stranger.uuid))).rejects.toMatchObject({ status: 404 });
    await expect(changeConnection(a.id, invite(a.uuid))).rejects.toMatchObject({ status: 404 });
    await expect(changeConnection(a.id, { ...invite(b.uuid), brickId: b.brick })).rejects.toMatchObject({ status: 404 });
    const { id } = await changeConnection(a.id, invite(b.uuid));
    await expect(changeConnection(stranger.id, { action: 'accept', id })).rejects.toMatchObject({ status: 404 });
    await expect(changeConnection(a.id, { action: 'accept', id })).rejects.toMatchObject({ status: 409 });
    await expect(changeConnection(a.id, { action: 'refuse', id })).rejects.toMatchObject({ status: 409 });
    await expect(changeConnection(b.id, { action: 'accept', id, brickId: a.brick })).rejects.toMatchObject({ status: 404 });
    await expect(changeConnection(b.id, { action: 'share', id, share: 'never' })).rejects.toMatchObject({ status: 409 });
    await prisma.bot.update({ where: { id: a.brick }, data: { enabled: false } });
    await expect(changeConnection(b.id, { action: 'accept', id })).rejects.toMatchObject({ status: 404 });
    expect((await listConnections(stranger.id)).connections).toEqual([]);
  });

  it('preserves both choices, the first question and the same request after a lost response', async () => {
    const { a, b } = await pair();
    const one = await prisma.bot.create({ data: { ownerId: a.id, name: 'Scout' } });
    const two = await prisma.bot.create({ data: { ownerId: b.id, name: 'Moss' } });
    const cmd = { ...invite(b.uuid), brickId: one.id };
    const [{ id }, repeat] = await Promise.all([changeConnection(a.id, cmd), changeConnection(a.id, cmd)]);
    expect(repeat).toEqual({ id });
    await expect(changeConnection(a.id, { ...cmd, question: 'What day?' })).rejects.toMatchObject({ status: 409 });
    expect((await listConnections(b.id)).connections).toMatchObject([
      { id, status: 'incoming', question, brickId: b.brick, friendBrick: { id: one.id } },
    ]);
    await changeConnection(b.id, { action: 'accept', id, brickId: two.id });
    await expect(changeConnection(b.id, { action: 'accept', id, brickId: b.brick })).rejects.toMatchObject({ status: 409 });
    expect((await listConnections(a.id)).connections).toMatchObject([
      { id, status: 'connected', question, brickId: one.id, friendBrick: { id: two.id } },
    ]);
    expect((await listConnections(a.id)).bricks[0]).toMatchObject({ id: a.brick, isDefault: true });
  });

  it('admits exactly one racing request, including when both people ask', async () => {
    const { a, b } = await pair();
    const both = await Promise.allSettled([changeConnection(a.id, invite(b.uuid)), changeConnection(b.id, invite(a.uuid))]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const where = orderedPair(a.id, b.id);
    const row = await prisma.brickConnection.findFirstOrThrow({ where });
    expect(await prisma.brickConnection.count({ where })).toBe(1);
    // Even a writer outside the pair lock cannot create a second live row.
    await expect(prisma.brickConnection.create({ data: { ...row, id: randomUUID(), requestKey: randomUUID() } })).rejects.toMatchObject({ code: 'P2002' });
  });

  it('keeps refusal identical to silence until the fixed deadline and prevents a new invitation until then', async () => {
    const { a, b } = await pair();
    const { id } = await changeConnection(a.id, invite(b.uuid));
    const before = await listConnections(a.id);
    const stored = await prisma.brickConnection.findUniqueOrThrow({ where: { id } });
    expect(stored.expiresAt.getTime() - stored.createdAt.getTime()).toBe(FRIEND_WAIT_MS);
    await changeConnection(b.id, { action: 'refuse', id });
    expect(await listConnections(a.id)).toEqual(before);
    expect((await listConnections(b.id)).connections).toEqual([]);
    await expect(changeConnection(b.id, { action: 'accept', id })).rejects.toMatchObject({ status: 409 });
    await expect(changeConnection(a.id, invite(b.uuid))).rejects.toMatchObject({ status: 409 });
    await prisma.brickConnection.update({ where: { id }, data: { expiresAt: new Date(0) } });
    const after = await listConnections(a.id);
    expect(after.connections).toEqual([{ ...before.connections[0], status: 'no-answer' }]);
    await prisma.brickConnection.update({ where: { id }, data: { refusedAt: null } });
    expect(await listConnections(a.id)).toEqual(after);
    expect((await changeConnection(a.id, invite(b.uuid))).id).not.toBe(id);
  });

  it('Stop cancels pending consent and does not reset a refusal deadline', async () => {
    const { a, b } = await pair();
    const { id } = await changeConnection(a.id, invite(b.uuid));
    await changeConnection(b.id, { action: 'refuse', id });
    await changeConnection(a.id, { action: 'stop', id });
    expect((await listConnections(a.id)).connections).toEqual([]);
    await expect(changeConnection(a.id, invite(b.uuid))).rejects.toMatchObject({ status: 409 });
    await expect(changeConnection(b.id, { action: 'accept', id })).rejects.toMatchObject({ status: 409 });
  });

  it('keeps one person’s choice private, with no automatic sharing on an unconnected calendar', async () => {
    const { a, b, id } = await connected();
    const before = await listConnections(a.id);
    await changeConnection(b.id, { action: 'share', id, share: 'never' });
    expect(await listConnections(a.id)).toEqual(before);
    const own = (await listConnections(b.id)).connections[0];
    expect(own).toMatchObject({ share: 'never', calendar: false });
    await expect(changeConnection(b.id, { action: 'share', id, share: 'free' })).rejects.toMatchObject({ code: 'calendar_unavailable' });
    await changeConnection(b.id, { action: 'share', id, share: 'ask' });
    expect((await listConnections(b.id)).connections[0].share).toBe('ask');
  });

  it('offers automatic free times only when that Brick has its owner’s Google Calendar connected', async () => {
    setAdapterForTests({} as ReadyMadeAdapter);
    try {
      const { b, id } = await connected();
      const calendar = await prisma.appConnection.create({ data: { ownerId: b.id, name: 'Google Calendar',
        serverUrl: 'https://example.test/link', source: 'ready_made', providerToolkit: 'googlecalendar',
        providerAccountId: 'account', providerConfirmedAt: new Date() } });
      await expect(changeConnection(b.id, { action: 'share', id, share: 'free' })).rejects.toMatchObject({ code: 'calendar_unavailable' });
      await prisma.botMcpServer.create({ data: { botId: b.brick, connectionId: calendar.id, name: 'Google Calendar',
        serverUrl: 'https://example.test/link' } });
      expect((await listConnections(b.id)).connections[0].calendar).toBe(true);
      await changeConnection(b.id, { action: 'share', id, share: 'free' });
      expect((await listConnections(b.id)).connections[0].share).toBe('free');
    } finally {
      setAdapterForTests(undefined);
    }
  });

  it('keeps both records and the friendship after End, with fresh consent on reconnect', async () => {
    const { a, b, id, friendship } = await connected();
    await changeConnection(a.id, { action: 'end', id });
    for (const owner of [a, b]) {
      expect((await listConnections(owner.id)).connections).toMatchObject([{ status: 'ended', question, id }]);
    }
    expect((await prisma.friendship.findUniqueOrThrow({ where: { id: friendship.id } })).status).toBe('accepted');
    const other = await changeConnection(b.id, invite(a.uuid));
    expect(other.id).not.toBe(id);
    await expect(changeConnection(b.id, { action: 'share', id, share: 'never' })).rejects.toMatchObject({ status: 409 });
    await changeConnection(a.id, { action: 'end', id });
    expect((await listConnections(a.id)).connections[0]).toMatchObject({ id: other.id, status: 'incoming' });
  });

  it.each(['remove', 'block', 'block_requests'] as const)('%s ends the connection even from the ordinary People controls', async (action) => {
    const { a, b, id } = await connected();
    await applyFriendAction(b, a, action);
    const row = await prisma.brickConnection.findUniqueOrThrow({ where: { id } });
    expect(row.endedAt).not.toBeNull();
    expect(row.liveKey).toBeNull();
    for (const owner of [a, b]) {
      expect((await listConnections(owner.id)).connections).toEqual([]);
      expect((await listConnections(owner.id)).friends).toEqual([]);
    }
    await expect(changeConnection(a.id, invite(b.uuid))).rejects.toMatchObject({ status: 404 });
    await expect(changeConnection(b.id, { action: 'share', id, share: 'never' })).rejects.toMatchObject({ status: 404 });
  });

  it('rolls back both sides of an interrupted unfriend in the same transaction', async () => {
    const { id, friendship } = await connected();
    await expect(prisma.$transaction(async (tx) => {
      await tx.friendship.delete({ where: { id: friendship.id } });
      const changed = await tx.brickConnection.findUniqueOrThrow({ where: { id } });
      if (!changed.endedAt) throw new Error('still connected');
      throw new Error('interrupted');
    })).rejects.toThrow('interrupted');
    expect((await prisma.brickConnection.findUniqueOrThrow({ where: { id } })).endedAt).toBeNull();
  });

  it('deletes both the connection and retained first question with either Brick or account', async () => {
    const first = await connected();
    await prisma.bot.delete({ where: { id: first.a.brick } });
    expect(await prisma.brickConnection.findUnique({ where: { id: first.id } })).toBeNull();
    const second = await connected();
    await prisma.user.delete({ where: { id: second.b.id } });
    expect(await prisma.brickConnection.findUnique({ where: { id: second.id } })).toBeNull();
  });
});

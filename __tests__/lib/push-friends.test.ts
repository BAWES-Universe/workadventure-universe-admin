import { memberWorldIdsOf } from '@/lib/access-scope';
import { prisma } from '@/lib/db';
import { sendPush } from '@/lib/push';
import { getActivity } from '@/lib/push-activity';
import { friendCameIn as queueEntry, friendWentLive as queueLive, deliverFriendNotices, FRIEND_IN_ROOM_EVERY_MS } from '@/lib/push-friends';
import { DEFAULT_PUSH_SETTINGS, getPushSettings } from '@/lib/push-settings';

jest.mock('@/lib/push', () => ({ ...jest.requireActual('@/lib/push'), sendPush: jest.fn(async () => 1) }));
jest.mock('@/lib/push-activity', () => ({ ...jest.requireActual('@/lib/push-activity'), getActivity: jest.fn(async () => null) }));
jest.mock('@/lib/push-settings', () => ({ ...jest.requireActual('@/lib/push-settings'), getPushSettings: jest.fn() }));
jest.mock('@/lib/access-scope', () => ({ memberWorldIdsOf: jest.fn(async () => new Set()) }));
jest.mock('@/lib/db', () => ({
  prisma: {
    $transaction: jest.fn(),
    room: { findUnique: jest.fn(), findFirst: jest.fn() },
    user: { findFirst: jest.fn(), findUnique: jest.fn() },
    friendship: { findUnique: jest.fn(), findMany: jest.fn() },
    pushDevice: { findMany: jest.fn() },
    ban: { findFirst: jest.fn() },
    playerBlock: { findFirst: jest.fn(), findMany: jest.fn() },
    pushSend: { createManyAndReturn: jest.fn(), updateMany: jest.fn(), createMany: jest.fn(), deleteMany: jest.fn() },
  },
}));

// Exercise both the durable queue and the immediate delivery, awaiting the latter only in these tests.
const friendCameIn = (...args: Parameters<typeof queueEntry>) => queueEntry(...args).then(deliverFriendNotices);
const friendWentLive = (...args: Parameters<typeof queueLive>) => queueLive(...args).then(deliverFriendNotices);
const delivery = { current: expect.any(Function), accepted: expect.any(Function), retry: expect.any(Function) };

const room = (isPublic = true) => ({
  id: 'r1',
  slug: 'lobby',
  name: 'Lobby',
  isPublic,
  world: { id: 'w1', universeId: 'un1', slug: 'main', isPublic: true, universe: { slug: 'bawes', isPublic: true, ownerId: 'owner' } },
});

const ali = (preferences: { key: string; value: unknown }[] = []) => ({ uuid: 'ali-uuid', name: 'Ali', preferences });
const inFront = { fronts: { tabtabtab: { at: Date.now(), chatRoomId: null } }, leftChatRoomId: null, leftChatAt: null };
const settings = { ...DEFAULT_PUSH_SETTINGS, friendInRoom: true, friendLive: true };

beforeEach(() => {
  jest.clearAllMocks();
  (prisma.$transaction as jest.Mock).mockImplementation(async callback => callback(prisma));
  (prisma.playerBlock.findMany as jest.Mock).mockResolvedValue([]);
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({ email: 'noura@example.test' });
  (prisma.pushSend.createManyAndReturn as jest.Mock).mockImplementation(async ({ data }) => data);
  (sendPush as jest.Mock).mockResolvedValue(1);
  (getActivity as jest.Mock).mockResolvedValue(null);
  (getPushSettings as jest.Mock).mockResolvedValue(settings);
  (memberWorldIdsOf as jest.Mock).mockResolvedValue(new Set());
  (prisma.playerBlock.findFirst as jest.Mock).mockResolvedValue(null);
  (prisma.ban.findFirst as jest.Mock).mockResolvedValue(null);
  (prisma.room.findUnique as jest.Mock).mockResolvedValue(room());
  (prisma.room.findFirst as jest.Mock).mockResolvedValue(room());
  (prisma.user.findFirst as jest.Mock).mockResolvedValue(ali());
  (prisma.friendship.findUnique as jest.Mock).mockResolvedValue({ status: 'accepted' });
  (prisma.friendship.findMany as jest.Mock).mockResolvedValue([{ user1Id: 'ali', user2Id: 'noura' }]);
  (prisma.pushDevice.findMany as jest.Mock).mockResolvedValue([{ id: 'device', userId: 'noura', user: { email: 'noura@example.test', preferences: [{ value: settings }] } }]);
  (prisma.pushSend.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
  (prisma.pushSend.createMany as jest.Mock).mockResolvedValue({ count: 1 });
});

describe('a friend in your room', () => {
  it('tells the universe owner, with the room to open', async () => {
    await friendCameIn('ali', 'r1');
    expect(sendPush).toHaveBeenCalledWith(
      'owner',
      'friendInRoom',
      { title: 'Ali', body: 'is in your Lobby', tag: 'friend-here:ali-uuid', url: '/@/bawes/main/lobby',
        friend: { kind: 'friendInRoom', id: expect.any(String), roomName: 'Lobby', expiresAt: expect.any(Number) } },
      { ttl: 3600, deviceIds: ['device'], delivery },
    );
  });

  it.each([
    ['their own room', () => undefined, 'owner'],
    ['switched off', () => (getPushSettings as jest.Mock).mockResolvedValue(DEFAULT_PUSH_SETTINGS), 'ali'],
    ['not a friend', () => (prisma.friendship.findUnique as jest.Mock).mockResolvedValue(null), 'ali'],
    ['blocked', () => (prisma.friendship.findUnique as jest.Mock).mockResolvedValue({ status: 'blocked' }), 'ali'],
    ['shares with no one', () => (prisma.user.findFirst as jest.Mock).mockResolvedValue(ali([{ key: 'people.shareRoom', value: 'nobody' }])), 'ali'],
    ['owner has Universe in front', () => (getActivity as jest.Mock).mockResolvedValue(inFront), 'ali'],
  ])('says nothing: %s', async (_case, arrange, visitor) => {
    arrange();
    await friendCameIn(visitor, 'r1');
    expect(sendPush).not.toHaveBeenCalled();
    expect(prisma.pushSend.createMany).not.toHaveBeenCalled();
  });

  // A card or chat Block leaves the friendship "accepted", whichever of the two made it.
  it('says nothing when either of the two has Blocked the other', async () => {
    (prisma.playerBlock.findFirst as jest.Mock).mockResolvedValue({ kind: 'requests' });
    await friendCameIn('ali', 'r1');
    expect(sendPush).not.toHaveBeenCalled();
    expect((prisma.playerBlock.findFirst as jest.Mock).mock.calls[0][0].where).toEqual({
      OR: [{ blockerId: 'owner', blockedId: 'ali' }, { blockerId: 'ali', blockedId: 'owner' }],
    });
  });

  it('once a day per friend: a second visit is quiet', async () => {
    (prisma.pushSend.createMany as jest.Mock).mockResolvedValue({ count: 0 });
    await friendCameIn('ali', 'r1');
    expect(sendPush).not.toHaveBeenCalled();
    const { queuedAt } = (prisma.pushSend.updateMany as jest.Mock).mock.calls[0][0].where;
    expect(Math.abs(Date.now() - FRIEND_IN_ROOM_EVERY_MS - queuedAt.lte.getTime())).toBeLessThan(5_000);
  });

  it('sends again once the day has passed', async () => {
    (prisma.pushSend.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    await friendCameIn('ali', 'r1');
    expect(sendPush).toHaveBeenCalled();
    expect(prisma.pushSend.createMany).not.toHaveBeenCalled();
  });

  it('reserves the whole day before sending and releases the lease only after a delivery', async () => {
    (sendPush as jest.Mock).mockImplementation(async () => {
      expect(prisma.pushSend.createMany).toHaveBeenCalled();
      expect(prisma.pushSend.updateMany).toHaveBeenCalledTimes(1);
      return 1;
    });
    await friendCameIn('ali', 'r1');
    const [{ queuedAt, sentAt, claim, dueAt }] = (prisma.pushSend.createMany as jest.Mock).mock.calls[0][0].data;
    expect(Math.abs(Date.now() - queuedAt.getTime())).toBeLessThan(5_000);
    expect(sentAt).toBeNull();
    expect(dueAt.getTime()).toBeGreaterThan(queuedAt.getTime());
    expect(prisma.pushSend.updateMany).toHaveBeenCalledTimes(2);
    expect((prisma.pushSend.updateMany as jest.Mock).mock.calls[1][0]).toMatchObject({
      where: { claim }, data: { claim: null, dueAt: null },
    });
    expect(prisma.pushSend.deleteMany).not.toHaveBeenCalled();
  });

  it('delivers once over two minutes even when every write after the delivery fails', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-30T08:00:00Z') });
    let row: Date | null = null;
    let delivered = false;
    const refuseAfterDelivery = () => {
      if (delivered) throw new Error('database away');
    };
    (prisma.pushSend.updateMany as jest.Mock).mockImplementation(async ({ where, data }) => {
      // Renewing an old row matches on age; anything else would be a write about a delivery already made.
      if (!where.queuedAt?.lte) refuseAfterDelivery();
      if (!row || row > where.queuedAt.lte) return { count: 0 };
      row = data.queuedAt;
      return { count: 1 };
    });
    (prisma.pushSend.createMany as jest.Mock).mockImplementation(async ({ data }) => {
      if (row) return { count: 0 };
      row = data[0].queuedAt;
      return { count: 1 };
    });
    (sendPush as jest.Mock).mockImplementation(async () => {
      delivered = true;
      return 1;
    });
    for (const wait of [0, 60_000, 61_000]) {
      jest.advanceTimersByTime(wait);
      await friendCameIn('ali', 'r1');
    }
    jest.useRealTimers();
    expect(sendPush).toHaveBeenCalledTimes(1);
  });

  it('does not count a send that reached no device', async () => {
    (sendPush as jest.Mock).mockResolvedValue(0);
    await friendCameIn('ali', 'r1');
    expect(prisma.pushSend.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'owner', tag: 'friend-here:ali-uuid', sentAt: null, claim: expect.any(String), noticeId: expect.any(String) },
    });
  });
});

describe('a friend goes live', () => {
  const slugs = { universe: 'bawes', world: 'main', room: 'lobby' };

  it('tells friends who switched it on', async () => {
    await friendWentLive('ali', slugs);
    expect(sendPush).toHaveBeenCalledWith(
      'noura',
      'friendLive',
      { title: 'Ali', body: 'is live in Lobby', tag: 'friend-live:ali-uuid', url: '/@/bawes/main/lobby',
        friend: { kind: 'friendLive', id: expect.any(String), roomName: 'Lobby', expiresAt: expect.any(Number) } },
      { ttl: 900, deviceIds: ['device'], delivery },
    );
  });

  it.each([
    ['switched off', () => (getPushSettings as jest.Mock).mockResolvedValue(DEFAULT_PUSH_SETTINGS)],
    ['shares with no one', () => (prisma.user.findFirst as jest.Mock).mockResolvedValue(ali([{ key: 'people.shareRoom', value: 'nobody' }]))],
    ['has Universe in front', () => (getActivity as jest.Mock).mockResolvedValue(inFront)],
    ['no friend has notifications on', () => (prisma.pushDevice.findMany as jest.Mock).mockResolvedValue([])],
    ['no such room', () => (prisma.room.findFirst as jest.Mock).mockResolvedValue(null)],
  ])('says nothing: %s', async (_case, arrange) => {
    arrange();
    await friendWentLive('ali', slugs);
    expect(sendPush).not.toHaveBeenCalled();
  });

  it.each(['noura', 'ali'])('says nothing when %s is banned from there', async (banned) => {
    (prisma.ban.findFirst as jest.Mock).mockImplementation(async ({ where }) => (where.AND[1].userId === banned ? { id: 'ban' } : null));
    await friendWentLive('ali', slugs);
    expect(sendPush).not.toHaveBeenCalled();
    // Bans of this world, its universe, or everywhere.
    expect((prisma.ban.findFirst as jest.Mock).mock.calls[0][0].where.AND[0]).toMatchObject({
      isActive: true,
      AND: [{ OR: [{ worldId: 'w1' }, { worldId: null, universeId: 'un1' }, { worldId: null, universeId: null }] }, expect.anything()],
    });
  });

  it('says nothing when either of the two has Blocked the other', async () => {
    (prisma.playerBlock.findFirst as jest.Mock).mockResolvedValue({ kind: 'person' });
    await friendWentLive('ali', slugs);
    expect(sendPush).not.toHaveBeenCalled();
  });

  it('acts on one report a minute from the same person', async () => {
    (prisma.pushSend.createMany as jest.Mock).mockImplementation(async ({ data }) => ({ count: data[0].tag === 'live-report' ? 0 : 1 }));
    await friendWentLive('ali', slugs);
    expect(prisma.friendship.findMany).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
  });

  it.each([
    ['the friendship ended', () => (prisma.friendship.findUnique as jest.Mock).mockResolvedValue(null)],
    [
      'sharing was switched off',
      () => (prisma.user.findFirst as jest.Mock).mockResolvedValueOnce(ali()).mockResolvedValue(ali([{ key: 'people.shareRoom', value: 'nobody' }])),
    ],
  ])('says nothing when %s while friends were being told', async (_case, arrange) => {
    arrange();
    await friendWentLive('ali', slugs);
    expect(sendPush).not.toHaveBeenCalled();
  });

  it.each(['ali', 'noura'])('lets a super admin (%s) count as able to get into a private room', async (admin) => {
    process.env.SUPER_ADMINS = `${admin}@example.test`;
    (prisma.room.findFirst as jest.Mock).mockResolvedValue(room(false));
    (prisma.room.findUnique as jest.Mock).mockResolvedValue(room(false));
    (prisma.user.findFirst as jest.Mock).mockResolvedValue({ ...ali(), email: 'ali@example.test' });
    (memberWorldIdsOf as jest.Mock).mockImplementation(async (id: string) => new Set(id === admin ? [] : ['w1']));
    await friendWentLive('ali', slugs);
    delete process.env.SUPER_ADMINS;
    expect(sendPush).toHaveBeenCalledTimes(1);
  });

  it('keeps a members-only room to those who can get in', async () => {
    (prisma.room.findFirst as jest.Mock).mockResolvedValue(room(false));
    (prisma.room.findUnique as jest.Mock).mockResolvedValue(room(false));
    (memberWorldIdsOf as jest.Mock).mockImplementation(async (id: string) => new Set(id === 'ali' ? ['w1'] : []));
    await friendWentLive('ali', slugs);
    expect(sendPush).not.toHaveBeenCalled();
  });

  it('does not believe a room the person cannot be in', async () => {
    (prisma.room.findFirst as jest.Mock).mockResolvedValue(room(false));
    (prisma.room.findUnique as jest.Mock).mockResolvedValue(room(false));
    await friendWentLive('ali', slugs);
    expect(prisma.friendship.findMany).not.toHaveBeenCalled();
  });
});

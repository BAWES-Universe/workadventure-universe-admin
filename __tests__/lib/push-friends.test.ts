import { memberWorldIdsOf } from '@/lib/access-scope';
import { prisma } from '@/lib/db';
import { sendPush } from '@/lib/push';
import { getActivity } from '@/lib/push-activity';
import { friendCameIn, friendWentLive, FRIEND_IN_ROOM_EVERY_MS } from '@/lib/push-friends';
import { DEFAULT_PUSH_SETTINGS, getPushSettings } from '@/lib/push-settings';

jest.mock('@/lib/push', () => ({ sendPush: jest.fn(async () => 1) }));
jest.mock('@/lib/push-activity', () => ({ ...jest.requireActual('@/lib/push-activity'), getActivity: jest.fn(async () => null) }));
jest.mock('@/lib/push-settings', () => ({ ...jest.requireActual('@/lib/push-settings'), getPushSettings: jest.fn() }));
jest.mock('@/lib/access-scope', () => ({ memberWorldIdsOf: jest.fn(async () => new Set()) }));
jest.mock('@/lib/db', () => ({
  prisma: {
    room: { findUnique: jest.fn(), findFirst: jest.fn() },
    user: { findFirst: jest.fn() },
    friendship: { findUnique: jest.fn(), findMany: jest.fn() },
    pushDevice: { findMany: jest.fn() },
    ban: { findFirst: jest.fn() },
    pushSend: { updateMany: jest.fn(), createMany: jest.fn(), deleteMany: jest.fn() },
  },
}));

const room = (isPublic = true) => ({
  id: 'r1',
  slug: 'lobby',
  name: 'Lobby',
  isPublic,
  world: { id: 'w1', slug: 'main', isPublic: true, universe: { slug: 'bawes', isPublic: true, ownerId: 'owner' } },
});

const ali = (preferences: { key: string; value: unknown }[] = []) => ({ uuid: 'ali-uuid', name: 'Ali', preferences });
const inFront = { fronts: { tabtabtab: { at: Date.now(), chatRoomId: null } }, leftChatRoomId: null, leftChatAt: null };
const settings = { ...DEFAULT_PUSH_SETTINGS, friendInRoom: true, friendLive: true };

beforeEach(() => {
  jest.clearAllMocks();
  (sendPush as jest.Mock).mockResolvedValue(1);
  (getActivity as jest.Mock).mockResolvedValue(null);
  (getPushSettings as jest.Mock).mockResolvedValue(settings);
  (memberWorldIdsOf as jest.Mock).mockResolvedValue(new Set());
  (prisma.ban.findFirst as jest.Mock).mockResolvedValue(null);
  (prisma.room.findUnique as jest.Mock).mockResolvedValue(room());
  (prisma.room.findFirst as jest.Mock).mockResolvedValue(room());
  (prisma.user.findFirst as jest.Mock).mockResolvedValue(ali());
  (prisma.friendship.findUnique as jest.Mock).mockResolvedValue({ status: 'accepted' });
  (prisma.friendship.findMany as jest.Mock).mockResolvedValue([{ user1Id: 'ali', user2Id: 'noura' }]);
  (prisma.pushDevice.findMany as jest.Mock).mockResolvedValue([{ userId: 'noura' }]);
  (prisma.pushSend.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
  (prisma.pushSend.createMany as jest.Mock).mockResolvedValue({ count: 1 });
});

describe('a friend in your room', () => {
  it('tells the universe owner, with the room to open', async () => {
    await friendCameIn('ali', 'r1');
    expect(sendPush).toHaveBeenCalledWith(
      'owner',
      'friendInRoom',
      { title: 'Ali', body: 'is in your Lobby', tag: 'friend-here:ali-uuid', url: '/@/bawes/main/lobby' },
      { ttl: 3600 },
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

  it('once a day per friend: a second visit is quiet', async () => {
    (prisma.pushSend.createMany as jest.Mock).mockResolvedValue({ count: 0 });
    await friendCameIn('ali', 'r1');
    expect(sendPush).not.toHaveBeenCalled();
    const { sentAt } = (prisma.pushSend.updateMany as jest.Mock).mock.calls[0][0].where;
    expect(Math.abs(Date.now() - FRIEND_IN_ROOM_EVERY_MS - sentAt.lte.getTime())).toBeLessThan(5_000);
  });

  it('sends again once the day has passed', async () => {
    (prisma.pushSend.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    await friendCameIn('ali', 'r1');
    expect(sendPush).toHaveBeenCalled();
    expect(prisma.pushSend.createMany).not.toHaveBeenCalled();
  });

  it('does not count a send that reached no device', async () => {
    (sendPush as jest.Mock).mockResolvedValue(0);
    await friendCameIn('ali', 'r1');
    expect(prisma.pushSend.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'owner', tag: 'friend-here:ali-uuid', sentAt: expect.any(Date) },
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
      { title: 'Ali', body: 'is live in Lobby', tag: 'friend-live:ali-uuid', url: '/@/bawes/main/lobby' },
      { ttl: 900 },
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
  });

  it('keeps a members-only room to those who can get in', async () => {
    (prisma.room.findFirst as jest.Mock).mockResolvedValue(room(false));
    (memberWorldIdsOf as jest.Mock).mockImplementation(async (id: string) => new Set(id === 'ali' ? ['w1'] : []));
    await friendWentLive('ali', slugs);
    expect(sendPush).not.toHaveBeenCalled();
  });

  it('does not believe a room the person cannot be in', async () => {
    (prisma.room.findFirst as jest.Mock).mockResolvedValue(room(false));
    await friendWentLive('ali', slugs);
    expect(prisma.friendship.findMany).not.toHaveBeenCalled();
  });
});

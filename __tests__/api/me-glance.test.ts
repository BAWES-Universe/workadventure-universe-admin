import { NextRequest } from 'next/server';
import { GET } from '@/app/api/me/glance/route';
import { getSessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/db', () => ({
  prisma: {
    world: { count: jest.fn() },
    appConnection: { count: jest.fn() },
    botsAiProvider: { count: jest.fn() },
    userPreference: { findMany: jest.fn() },
    room: { findFirst: jest.fn() },
    membershipInvitation: { findFirst: jest.fn() },
    favorite: { findFirst: jest.fn() },
  },
}));

const request = (headers: Record<string, string> = {}) => new NextRequest('http://localhost:3333/api/me/glance', { headers });
const counted = (count: number, ofThem: number) => async ({ where }: { where: Record<string, unknown> }) =>
  'signInLostAt' in where || 'downSince' in where ? ofThem : count;

beforeEach(() => {
  jest.resetAllMocks();
  (getSessionUser as jest.Mock).mockResolvedValue({ id: 'user-a' });
  (prisma.world.count as jest.Mock).mockResolvedValue(4);
  (prisma.appConnection.count as jest.Mock).mockImplementation(counted(3, 1));
  (prisma.botsAiProvider.count as jest.Mock).mockImplementation(counted(2, 0));
  (prisma.userPreference.findMany as jest.Mock).mockResolvedValue([{ key: 'people.shareRoom', value: 'friends' }]);
  (prisma.room.findFirst as jest.Mock).mockResolvedValue({ id: 'room-1' });
  (prisma.membershipInvitation.findFirst as jest.Mock).mockResolvedValue(null);
  (prisma.favorite.findFirst as jest.Mock).mockResolvedValue(null);
});

describe('/api/me/glance', () => {
  it('counts only what is the caller’s own', async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      worlds: 4,
      apps: { connected: 3, signedOut: 1 },
      aiKeys: { saved: 2, stopped: 0 },
      shareRoom: 'friends',
      firstSteps: { room: true, invite: false, star: false },
    });
    expect(prisma.room.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { world: { universe: { ownerId: 'user-a' } } } }));
    expect(prisma.world.count).toHaveBeenCalledWith({ where: { roomAccesses: { some: { userId: 'user-a' } } } });
    for (const mock of [prisma.appConnection.count, prisma.botsAiProvider.count] as unknown as jest.Mock[]) {
      for (const [{ where }] of mock.mock.calls) expect(where.ownerId).toBe('user-a');
    }
  });

  it('reads the two old switches of someone who never chose who sees their room', async () => {
    (prisma.userPreference.findMany as jest.Mock).mockResolvedValue([{ key: 'people.hideLocation', value: true }]);
    expect((await (await GET(request())).json()).shareRoom).toBe('nobody');
  });

  it('takes a link they sent for an invitation, and says nothing of steps they hid', async () => {
    (prisma.userPreference.findMany as jest.Mock).mockResolvedValue([{ key: 'guidance.dismissed.firstInvite', value: { hidden: true } }]);
    expect((await (await GET(request())).json()).firstSteps).toEqual({ room: true, invite: true, star: false });
    (prisma.userPreference.findMany as jest.Mock).mockResolvedValue([{ key: 'guidance.dismissed.getStarted', value: { hidden: true } }]);
    expect((await (await GET(request())).json()).firstSteps).toBeNull();
    // Shown again in Orbit
    (prisma.userPreference.findMany as jest.Mock).mockResolvedValue([{ key: 'guidance.dismissed.getStarted', value: { hidden: false } }]);
    expect((await (await GET(request())).json()).firstSteps).not.toBeNull();
  });

  it('wants someone signed in, and the right origin', async () => {
    (getSessionUser as jest.Mock).mockResolvedValue(null);
    expect((await GET(request())).status).toBe(401);
    expect((await GET(request({ Origin: 'https://evil.example' }))).status).toBe(403);
    expect(prisma.world.count).not.toHaveBeenCalled();
  });
});

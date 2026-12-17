/**
 * One room entry is one visit (game #1233). The game asks Orbit about the player twice per entry: on page load (/me)
 * and again on join. It marks the first ask with recordVisit=0, so only the join saves a visit and posts a Discord note.
 * Without the mark (the join, or an older game) Orbit records as before.
 */
import { NextRequest } from 'next/server';

jest.mock('@/lib/db', () => ({
  prisma: {
    user: { findFirst: jest.fn() },
    world: { findFirst: jest.fn() },
    room: { findFirst: jest.fn() },
    ban: { findFirst: jest.fn().mockResolvedValue(null) },
    worldMember: { findUnique: jest.fn().mockResolvedValue(null) },
    userAvatar: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), upsert: jest.fn().mockResolvedValue({}) },
    visitCard: { findUnique: jest.fn().mockResolvedValue(null) },
    bot: { findFirst: jest.fn() },
    roomAccess: { create: jest.fn().mockResolvedValue({}) },
  },
}));
jest.mock('@/lib/oidc', () => ({ authenticateRequest: jest.fn().mockResolvedValue({ isAuthenticated: false }) }));
// Who may wear what is covered in room-access-wearing-wins.test.ts
jest.mock('@/lib/woka-wearable', () => ({
  wearableHere: jest.fn().mockResolvedValue({ wearable: true }),
  companionWearableHere: jest.fn().mockResolvedValue({ wearable: true }),
}));
jest.mock('@/lib/discord', () => ({ notifyRoomAccess: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/avatar-catalog-validator', () => ({
  resolveTextureUrls: jest.fn(async (_prisma: unknown, ids: string[]) => ({ valid: ids.every((id) => id !== 'bad'), textures: ids.map((id) => ({ id })) })),
  resolveCompanionTexture: jest.fn().mockResolvedValue({ valid: true, texture: null }),
}));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: () => false }));
jest.mock('@/lib/roles', () => {
  const actual = jest.requireActual('@/lib/roles');
  return {
    ...actual,
    // Mona's roles in this universe would let her edit maps
    permissionsForWorld: jest.fn(async ({ userId }: { userId: string | null }) => actual.permissionsFromTags(userId === 'u1' ? ['admin'] : [])),
  };
});

import { prisma } from '@/lib/db';
import { GET as roomAccess } from '@/app/api/room/access/route';
import { notifyRoomAccess } from '@/lib/discord';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;

async function enter(query: string) {
  const url = `http://localhost/api/room/access?${query}&playUri=${encodeURIComponent('http://play.test/@/uni/world/room')}`;
  const request = new NextRequest(url, { headers: { Authorization: process.env.ADMIN_API_TOKEN as string } });
  return (await roomAccess(request)).json();
}

beforeAll(() => {
  process.env.ADMIN_API_TOKEN = 'test-token';
});
beforeEach(() => {
  jest.clearAllMocks();
  db.world.findFirst.mockResolvedValue({ id: 'w', universeId: 'un', isPublic: true, universe: { id: 'un', slug: 'uni', isPublic: true, ownerId: 'someone' } });
  db.room.findFirst.mockResolvedValue({ id: 'r', isPublic: true });
  db.user.findFirst.mockResolvedValue(null);
});

describe('GET /api/room/access, one entry is one visit (#1233)', () => {
  it('saves no visit and sends no Discord note for the page-load ask, and still answers in full', async () => {
    const body = await enter('userIdentifier=guest-uuid&name=Nova&recordVisit=0');
    expect(body).toMatchObject({ status: 'ok', username: 'Nova', userUuid: 'guest-uuid' });
    expect(db.roomAccess.create).not.toHaveBeenCalled();
    expect(notifyRoomAccess).not.toHaveBeenCalled();
  });

  it('saves one visit and one Discord note for the join', async () => {
    await enter('userIdentifier=guest-uuid&name=Nova');
    expect(db.roomAccess.create).toHaveBeenCalledTimes(1);
    expect(notifyRoomAccess).toHaveBeenCalledTimes(1);
  });

  it('counts a page load followed by a join as one visit', async () => {
    await enter('userIdentifier=guest-uuid&name=Nova&recordVisit=0');
    await enter('userIdentifier=guest-uuid&name=Nova');
    expect(db.roomAccess.create).toHaveBeenCalledTimes(1);
    expect(notifyRoomAccess).toHaveBeenCalledTimes(1);
  });

  it.each(['1', '', 'false', 'no'])('records as before for recordVisit=%p: only 0 skips', async (value) => {
    await enter(`userIdentifier=guest-uuid&recordVisit=${value}`);
    expect(db.roomAccess.create).toHaveBeenCalledTimes(1);
    expect(notifyRoomAccess).toHaveBeenCalledTimes(1);
  });
});

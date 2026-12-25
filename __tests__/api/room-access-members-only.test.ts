/**
 * Members-only places: /api/room/access lets someone into a room only when the room, its world and its universe are
 * all public, or they own the universe, are a member of the world, are a super admin, or are one of the room's bots.
 */
import { NextRequest } from 'next/server';

jest.mock('@/lib/db', () => ({
  prisma: {
    user: { findFirst: jest.fn(), update: jest.fn() },
    world: { findFirst: jest.fn() },
    room: { findFirst: jest.fn() },
    ban: { findFirst: jest.fn().mockResolvedValue(null) },
    worldMember: { findUnique: jest.fn() },
    userAvatar: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), upsert: jest.fn().mockResolvedValue({}) },
    visitCard: { findUnique: jest.fn().mockResolvedValue(null) },
    bot: { findFirst: jest.fn() },
    roomAccess: { create: jest.fn().mockResolvedValue({}) },
    roomTemplateMap: { findFirst: jest.fn() },
  },
}));
jest.mock('@/lib/oidc', () => ({ authenticateRequest: jest.fn().mockResolvedValue({ isAuthenticated: false }) }));
// The person's current Woka is not what these tests are about: none on record, so entry goes ahead with what the game sent
jest.mock('@/lib/user-outfits', () => ({ currentOutfit: jest.fn().mockResolvedValue(null), recordOutfitPick: jest.fn().mockResolvedValue(undefined) }));
// Who may wear what is covered in room-access-wearing-wins.test.ts
jest.mock('@/lib/woka-wearable', () => ({
  wearableHere: jest.fn().mockResolvedValue({ wearable: true }),
  companionWearableHere: jest.fn().mockResolvedValue({ wearable: true }),
}));
jest.mock('@/lib/discord', () => ({ notifyRoomAccess: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/avatar-catalog-validator', () => ({
  resolveTextureUrls: jest.fn().mockResolvedValue({ valid: true, textures: [] }),
  resolveCompanionTexture: jest.fn().mockResolvedValue({ valid: true, texture: null }),
}));
jest.mock('@/lib/brick-visit', () => ({ brickIsHereFor: jest.fn().mockResolvedValue(false) }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: (email: string | null) => email === 'root@example.test' }));

import { prisma } from '@/lib/db';
import { authenticateRequest } from '@/lib/oidc';
import { brickIsHereFor as brickIsHereForFn } from '@/lib/brick-visit';
import { wearableHere as wearableHereFn } from '@/lib/woka-wearable';
import { GET as roomAccess } from '@/app/api/room/access/route';
import { notifyRoomAccess } from '@/lib/discord';
import { tryRoomSlug } from '@/lib/try-map';

const wearableHere = wearableHereFn as jest.Mock;
const brickIsHereFor = brickIsHereForFn as jest.Mock;
const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;

const USERS: Record<string, { id: string; uuid: string; email: string; name: string; isGuest: boolean }> = {
  'uuid-owner': { id: 'u-owner', uuid: 'uuid-owner', email: 'owner@example.test', name: 'Owner', isGuest: false },
  'uuid-member': { id: 'u-member', uuid: 'uuid-member', email: 'm@example.test', name: 'Member', isGuest: false },
  'uuid-stranger': { id: 'u-stranger', uuid: 'uuid-stranger', email: 's@example.test', name: 'Stranger', isGuest: false },
  'uuid-root': { id: 'u-root', uuid: 'uuid-root', email: 'root@example.test', name: 'Root', isGuest: false },
};
const BOT = 'bot-11111111-2222-4333-8444-555555555555';

function place({ room = true, world = true, universe = true }) {
  db.world.findFirst.mockResolvedValue({
    id: 'w',
    universeId: 'un',
    isPublic: world,
    universe: { id: 'un', slug: 'uni', isPublic: universe, ownerId: 'u-owner' },
  });
  db.room.findFirst.mockResolvedValue({ id: 'r', isPublic: room });
}

async function enter(userIdentifier: string, signedIn = true, room = 'room') {
  // A signed-in person is vouched for by their token; anybody else is only a name in the address
  (authenticateRequest as jest.Mock).mockResolvedValue(
    signedIn && USERS[userIdentifier]
      ? { isAuthenticated: true, identifier: userIdentifier, email: USERS[userIdentifier].email }
      : { isAuthenticated: false },
  );
  const url = `http://localhost/api/room/access?userIdentifier=${userIdentifier}&playUri=${encodeURIComponent(
    `http://play.test/@/uni/world/${room}`,
  )}${signedIn && USERS[userIdentifier] ? '&accessToken=signed-in-token' : ''}`;
  const request = new NextRequest(url, { headers: { Authorization: process.env.ADMIN_API_TOKEN as string } });
  const body = await (await roomAccess(request)).json();
  return body.status === 'ok' ? 'ok' : body.code;
}

describe('GET /api/room/access, members-only places', () => {
  beforeAll(() => {
    process.env.ADMIN_API_TOKEN = 'test-token';
  });
  beforeEach(() => {
    jest.clearAllMocks();
    db.user.findFirst.mockImplementation(({ where }) => Promise.resolve(USERS[where.OR[0].uuid] ?? null));
    db.user.update.mockImplementation(({ where, data }) =>
      Promise.resolve({ ...Object.values(USERS).find((candidate) => candidate.id === where.id), ...data }),
    );
    db.worldMember.findUnique.mockImplementation(({ where }) =>
      Promise.resolve(where.userId_worldId.userId === 'u-member' ? { id: 'm', tags: ['member'] } : null),
    );
    db.bot.findFirst.mockImplementation(({ where }) =>
      Promise.resolve(where.id === BOT.slice(4) && where.roomId === 'r' ? { id: where.id } : null),
    );
    wearableHere.mockResolvedValue({ wearable: true });
  });

  it('lets everyone into an open room', async () => {
    place({});
    expect(await enter('guest-123')).toBe('ok');
    expect(await enter('uuid-stranger')).toBe('ok');
  });

  it.each([
    ['a private room', { room: false }],
    ['a room in a private world', { world: false }],
    ['a room in a private universe', { universe: false }],
  ])('keeps guests and strangers out of %s', async (_label, visibility) => {
    place(visibility);
    expect(await enter('guest-123')).toBe('MEMBERS_ONLY');
    expect(await enter('uuid-stranger')).toBe('MEMBERS_ONLY');
    expect(db.roomAccess.create).not.toHaveBeenCalled();
  });

  it.each(['uuid-member', 'uuid-owner', 'uuid-root'])('lets %s into a members-only room', async (who) => {
    place({ world: false });
    expect(await enter(who)).toBe('ok');
  });

  it.each(['uuid-member', 'uuid-owner', 'uuid-root'])(
    "does not let somebody who has not signed in in as %s by naming them",
    async (who) => {
      place({ world: false });
      expect(await enter(who, false)).toBe('MEMBERS_ONLY');
    },
  );

  it("lets only the room's own bots into a members-only room", async () => {
    place({ room: false });
    expect(await enter(BOT)).toBe('ok');
    expect(await enter('bot-99999999-2222-4333-8444-555555555555')).toBe('MEMBERS_ONLY');
  });

  describe('a Brick that has no room of its own', () => {
    const BRICK = 'bot-aaaaaaaa-2222-4333-8444-555555555555';
    // Orbit answers whether the Brick is here right now (a live visit or a valid home in this room: lib/brick-visit.ts brickIsHereFor, covered against a real database)
    const brickIs = (here: boolean) => brickIsHereFor.mockResolvedValue(here);

    it('is one of the room\'s bots while it is here: it gets in, and is not held to a guest\'s Woka rules', async () => {
      place({ room: false });
      brickIs(true);
      // The guest rule would refuse a Brick colour (it is in no catalog set and not in the game's list)
      wearableHere.mockResolvedValue({ wearable: false, reason: 'removed' });
      expect(await enter(BRICK)).toBe('ok');
      expect(wearableHere).not.toHaveBeenCalled();
    });

    it('is a stranger in a room it is not visiting or living in, or where its visit or home no longer holds', async () => {
      place({ room: false });
      brickIs(false);
      expect(await enter(BRICK)).toBe('MEMBERS_ONLY');
      expect(brickIsHereFor).toHaveBeenCalledWith(BRICK.slice(4), 'http://play.test/@/uni/world/room');
    });

    it("is never asked about for a guest whose id is the Brick's own id without bot- in front", async () => {
      place({ room: false });
      brickIs(true);
      expect(await enter(BRICK.slice(4))).toBe('MEMBERS_ONLY');
      expect(await enter(BRICK.slice(4), false)).toBe('MEMBERS_ONLY');
      expect(brickIsHereFor).not.toHaveBeenCalled();
    });
  });
});

describe('"Walk through it first": an address with no room behind it', () => {
  const mine = tryRoomSlug('try', 'map-1', 'u-owner');
  beforeAll(() => {
    process.env.ADMIN_API_TOKEN = 'test-token';
  });
  beforeEach(() => {
    jest.clearAllMocks();
    db.user.findFirst.mockImplementation(({ where }) => Promise.resolve(USERS[where.OR[0].uuid] ?? null));
    db.user.update.mockImplementation(({ where, data }) =>
      Promise.resolve({ ...Object.values(USERS).find((candidate) => candidate.id === where.id), ...data }),
    );
    db.worldMember.findUnique.mockResolvedValue(null);
    place({});
    db.room.findFirst.mockResolvedValue(null);
    db.roomTemplateMap.findFirst.mockResolvedValue({ id: 'map-1', name: 'Tea Garden', mapUrl: 'https://x/tea.tmj' });
  });

  it('lets in only the person it was made for, and writes nothing down', async () => {
    expect(await enter('uuid-owner', true, mine)).toBe('ok');
    expect(db.roomAccess.create).not.toHaveBeenCalled();
    expect(notifyRoomAccess).not.toHaveBeenCalled();
    expect(await enter('uuid-root', true, mine)).toBe('ROOM_NOT_FOUND');
    expect(await enter('uuid-owner', false, mine)).toBe('ROOM_NOT_FOUND');
  });

  it('is nowhere once the map is off the list', async () => {
    db.roomTemplateMap.findFirst.mockResolvedValue(null);
    expect(await enter('uuid-owner', true, mine)).toBe('ROOM_NOT_FOUND');
  });

  it('opens a hidden map for a super admin only', async () => {
    expect(await enter('uuid-root', true, tryRoomSlug('check', 'map-1', 'u-root'))).toBe('ok');
    expect(db.roomTemplateMap.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: { id: 'map-1' } }));
    expect(await enter('uuid-owner', true, tryRoomSlug('check', 'map-1', 'u-owner'))).toBe('ROOM_NOT_FOUND');
  });

  it('keeps a real room of that address a real room', async () => {
    db.room.findFirst.mockResolvedValue({ id: 'r', isPublic: true });
    expect(await enter('uuid-owner', true, mine)).toBe('ok');
    expect(db.roomAccess.create).toHaveBeenCalled();
  });
});

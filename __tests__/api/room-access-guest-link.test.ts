/**
 * A guest who signs in joins their account in Visitors (#630): the game sends the guest id the device used before once,
 * right after sign-in, and the visits saved under it that belong to no account move onto the account. Only that id,
 * only for an account whose token Orbit verified, and a failure never stops anyone getting in.
 */
import { NextRequest } from 'next/server';

jest.mock('@/lib/account/leaving-check', () => ({ isLeaving: jest.fn(async () => false) }));
jest.mock('@/lib/db', () => {
  const prisma: Record<string, unknown> = {
    user: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    world: { findFirst: jest.fn() },
    room: { findFirst: jest.fn() },
    ban: { findFirst: jest.fn().mockResolvedValue(null) },
    worldMember: { findUnique: jest.fn().mockResolvedValue(null) },
    userAvatar: { findUnique: jest.fn().mockResolvedValue(null) },
    visitCard: { findUnique: jest.fn().mockResolvedValue(null) },
    bot: { findFirst: jest.fn().mockResolvedValue(null) },
    roomAccess: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn(), updateMany: jest.fn() },
    roomAccessRelink: { createMany: jest.fn() },
  };
  prisma.$transaction = jest.fn((callback: (tx: unknown) => unknown) => callback(prisma));
  return { prisma };
});
jest.mock('@/lib/oidc', () => ({ authenticateRequest: jest.fn() }));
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
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn(), captureException: jest.fn() }));
// What it hands over is covered in guest-brick-db.test.ts
jest.mock('@/lib/guest-brick', () => ({
  adoptGuestChatKeepingIt: jest.fn().mockResolvedValue({ adopted: false }),
  finishKeptGuestChats: jest.fn().mockResolvedValue(0),
  GuestChatNotKeptError: class GuestChatNotKeptError extends Error {},
}));

import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { authenticateRequest } from '@/lib/oidc';
import { GET as roomAccess } from '@/app/api/room/access/route';
import { isLinkableGuestId } from '@/lib/guest-sign-in-link';
import { adoptGuestChatKeepingIt as adoptGuestChat, finishKeptGuestChats, GuestChatNotKeptError } from '@/lib/guest-brick';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;

const GUEST = '5b522f38-d7d2-4e37-be94-2476cb1efdfe';
const ACCOUNT = { id: 'u1', uuid: 'elj-uuid', email: 'elj@example.test', name: 'el-j', isGuest: false, matrixChatId: null };
const SIGNED_IN = { isAuthenticated: true, identifier: 'elj-uuid', email: 'elj@example.test', name: 'el-j' };
const OLD_VISITS = [
  { id: 'v1', userUuid: GUEST, userId: null, userName: 'el-j', userEmail: null, isGuest: true },
  { id: 'v2', userUuid: GUEST, userId: null, userName: null, userEmail: null, isGuest: true },
];

async function enter(extra = '', identifier = 'elj-uuid') {
  const url = `http://localhost/api/room/access?userIdentifier=${identifier}&accessToken=token${extra}&playUri=${encodeURIComponent('http://play.test/@/uni/world/room')}`;
  const request = new NextRequest(url, { headers: { Authorization: process.env.ADMIN_API_TOKEN as string } });
  return (await roomAccess(request)).json();
}

beforeAll(() => {
  process.env.ADMIN_API_TOKEN = 'test-token';
});
beforeEach(() => {
  jest.clearAllMocks();
  (authenticateRequest as jest.Mock).mockResolvedValue(SIGNED_IN);
  db.world.findFirst.mockResolvedValue({ id: 'w', universeId: 'un', isPublic: true, universe: { id: 'un', slug: 'uni', isPublic: true, ownerId: 'owner' } });
  db.room.findFirst.mockResolvedValue({ id: 'r', isPublic: true });
  db.user.findFirst.mockResolvedValue(ACCOUNT);
  db.user.update.mockImplementation(({ data }) => Promise.resolve({ ...ACCOUNT, ...data }));
  db.user.findUnique.mockResolvedValue(null);
  db.roomAccess.findMany.mockResolvedValue(OLD_VISITS);
  db.roomAccess.updateMany.mockResolvedValue({ count: 2 });
});

describe('GET /api/room/access, a guest signing in (#630)', () => {
  it('moves the visits made under the guest id onto the account, logged so they can be undone, still marked not signed in', async () => {
    const body = await enter(`&previousGuestUuid=${GUEST}`);
    expect(body.status).toBe('ok');
    expect(db.roomAccess.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userUuid: GUEST, userId: null } }));
    expect(db.roomAccessRelink.createMany).toHaveBeenCalledWith({
      data: [
        { roomAccessId: 'v1', userId: 'u1', oldUserUuid: GUEST, oldUserId: null, oldUserName: 'el-j', oldUserEmail: null, oldIsGuest: true },
        { roomAccessId: 'v2', userId: 'u1', oldUserUuid: GUEST, oldUserId: null, oldUserName: null, oldUserEmail: null, oldIsGuest: true },
      ],
    });
    expect(db.roomAccess.updateMany).toHaveBeenCalledTimes(1);
    expect(db.roomAccess.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['v1', 'v2'] }, userId: null },
      data: { userId: 'u1', userUuid: 'elj-uuid', isGuest: false, userName: 'el-j', userEmail: 'elj@example.test' },
    });
    // Nothing is marked signed in, so Visitors lists them as Guest inside the card
    expect(JSON.stringify(db.roomAccess.updateMany.mock.calls)).not.toContain('isAuthenticated');
  });

  it('moves nothing when the guest id has no visits left without an account (a second account sending the same id)', async () => {
    db.roomAccess.findMany.mockResolvedValue([]);
    const body = await enter(`&previousGuestUuid=${GUEST}`);
    expect(body.status).toBe('ok');
    expect(db.roomAccessRelink.createMany).not.toHaveBeenCalled();
    expect(db.roomAccess.updateMany).not.toHaveBeenCalled();
  });

  it('logs only the visits this sign-in moved when another sign-in with the same guest id got some of them first', async () => {
    db.roomAccess.findMany.mockResolvedValueOnce(OLD_VISITS).mockResolvedValueOnce([{ id: 'v2' }]);
    db.roomAccess.updateMany.mockResolvedValue({ count: 1 });
    await enter(`&previousGuestUuid=${GUEST}`);
    expect(db.roomAccessRelink.createMany).toHaveBeenCalledTimes(1);
    expect(db.roomAccessRelink.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ roomAccessId: 'v2' })] });
  });

  it('logs nothing when another sign-in with the same guest id got every visit first', async () => {
    db.roomAccess.updateMany.mockResolvedValue({ count: 0 });
    await enter(`&previousGuestUuid=${GUEST}`);
    expect(db.roomAccessRelink.createMany).not.toHaveBeenCalled();
  });

  it("never hands over an id that is some account's own", async () => {
    db.user.findUnique.mockResolvedValue({ id: 'someone-else' });
    await enter(`&previousGuestUuid=${GUEST}`);
    expect(db.roomAccess.updateMany).not.toHaveBeenCalled();
  });

  it('does nothing without the id, as every visit did before', async () => {
    await enter();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('does nothing when the sign-in could not be verified: whoever sent it is a guest, not that account (#408)', async () => {
    (authenticateRequest as jest.Mock).mockResolvedValue({ isAuthenticated: false });
    const body = await enter(`&previousGuestUuid=${GUEST}`);
    expect(body.status).toBe('ok');
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('still lets the person in when the move fails, and tells Sentry', async () => {
    db.roomAccess.findMany.mockRejectedValue(new Error('db down'));
    const body = await enter(`&previousGuestUuid=${GUEST}`);
    expect(body.status).toBe('ok');
    expect(Sentry.captureException).toHaveBeenCalled();
  });
});

describe('GET /api/room/access, a guest signing in with a chat with the Brick for guests (game #1997)', () => {
  it('hands that chat to the account that signed in, under the guest id the game checked', async () => {
    const body = await enter(`&previousGuestUuid=${GUEST}`);
    expect(body.status).toBe('ok');
    expect(adoptGuestChat).toHaveBeenCalledTimes(1);
    expect(adoptGuestChat).toHaveBeenCalledWith(GUEST, 'u1');
  });

  it('hands nothing over without that id, when the sign-in was not verified, or for an id that is some account’s own', async () => {
    await enter();
    (authenticateRequest as jest.Mock).mockResolvedValue({ isAuthenticated: false });
    await enter(`&previousGuestUuid=${GUEST}`);
    (authenticateRequest as jest.Mock).mockResolvedValue(SIGNED_IN);
    await enter(`&previousGuestUuid=${ACCOUNT.uuid}`);
    expect(adoptGuestChat).not.toHaveBeenCalled();
  });

  it('still lets the person in when the hand-over fails, and tells Sentry', async () => {
    (adoptGuestChat as jest.Mock).mockRejectedValueOnce(new Error('db down'));
    const body = await enter(`&previousGuestUuid=${GUEST}`);
    expect(body.status).toBe('ok');
    expect(Sentry.captureException).toHaveBeenCalled();
  });
});

describe('GET /api/room/access, a guest id that could not be kept', () => {
  it('shows the retry screen when the hand-over failed and the id could not be written down either, so the game asks again with it', async () => {
    (adoptGuestChat as jest.Mock).mockRejectedValueOnce(new GuestChatNotKeptError(new Error('hand-over'), new Error('keep')));
    const body = await enter(`&previousGuestUuid=${GUEST}`);
    expect(body).toMatchObject({ status: 'error', type: 'retry', code: 'GUEST_CHAT_NOT_KEPT' });
    expect(Sentry.captureException).toHaveBeenCalled();
  });
});

describe('GET /api/room/access, a hand-over that failed is finished on a later visit', () => {
  it('finishes what was kept for the account on every verified visit, even with no guest id sent, and before a new hand-over', async () => {
    const order: string[] = [];
    (finishKeptGuestChats as jest.Mock).mockImplementationOnce(async () => { order.push('kept'); return 1; });
    (adoptGuestChat as jest.Mock).mockImplementationOnce(async () => { order.push('new'); return { adopted: false }; });
    await enter(`&previousGuestUuid=${GUEST}`);
    expect(order).toEqual(['kept', 'new']);
    await enter();
    expect(finishKeptGuestChats).toHaveBeenCalledTimes(2);
    expect(finishKeptGuestChats).toHaveBeenLastCalledWith('u1');
  });

  it('finishes nothing for a visit whose sign-in could not be verified, and still lets the person in when finishing fails', async () => {
    (authenticateRequest as jest.Mock).mockResolvedValue({ isAuthenticated: false });
    await enter();
    expect(finishKeptGuestChats).not.toHaveBeenCalled();
    (authenticateRequest as jest.Mock).mockResolvedValue(SIGNED_IN);
    (finishKeptGuestChats as jest.Mock).mockRejectedValueOnce(new Error('db down'));
    const body = await enter();
    expect(body.status).toBe('ok');
    expect(Sentry.captureException).toHaveBeenCalled();
  });
});

describe('isLinkableGuestId', () => {
  it('is only a uuid, and never the account’s own', () => {
    expect(isLinkableGuestId(GUEST, 'elj-uuid')).toBe(true);
    expect(isLinkableGuestId(GUEST.toUpperCase(), 'elj-uuid')).toBe(true);
    expect(isLinkableGuestId(GUEST, GUEST)).toBe(false);
    for (const bad of [null, undefined, '', 'a@b.co', `unverified-${'a'.repeat(32)}`, 'bot-123', 'elj-uuid', `${GUEST}x`]) expect(isLinkableGuestId(bad, 'elj-uuid')).toBe(false);
  });
});

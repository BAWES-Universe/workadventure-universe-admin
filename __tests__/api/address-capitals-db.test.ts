/**
 * Addresses are treated as the same whatever their capitals. Needs ROLES_DB_TEST=yes and a DATABASE_URL.
 *
 * @jest-environment node
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@/lib/oidc', () => ({ authenticateRequest: jest.fn(), validateAccessToken: jest.fn() }));
jest.mock('@/lib/session-store', () => ({ sessionStore: { createSession: jest.fn(async () => ({ sessionId: 'orb_sess_v2_test', expiresAt: 1 })) } }));
jest.mock('@/lib/discord', () => ({ notifyRoomAccess: jest.fn().mockResolvedValue(undefined) }));

import { prisma } from '@/lib/db';
import { authenticateRequest, validateAccessToken } from '@/lib/oidc';
import { exchangeOidcAccessToken } from '@/lib/oidc-session-exchange';
import { isSuperAdmin } from '@/lib/super-admin';
import { GET as roomAccess } from '@/app/api/room/access/route';
import { GET as configs } from '@/app/api/bots/configuration/route';
import { getSessionUser } from '@/lib/auth-session';
jest.mock('@/lib/auth-session', () => ({ ...jest.requireActual('@/lib/auth-session'), getSessionUser: jest.fn(async () => null) }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const ADMIN = `keeper-${tag}@example.test`;
const OTHER_CAPITALS = `Keeper-${tag}@Example.test`;

describe('who is a super admin', () => {
  const before = process.env.SUPER_ADMINS;
  beforeAll(() => {
    process.env.SUPER_ADMINS = ' Kim@Example.test ';
  });
  afterAll(() => {
    process.env.SUPER_ADMINS = before;
  });

  it('is read without capitals, A to Z only', () => {
    expect(isSuperAdmin('kim@example.test')).toBe(true);
    expect(isSuperAdmin('KIM@EXAMPLE.TEST')).toBe(true);
    expect(isSuperAdmin('\u212Aim@example.test')).toBe(false);
    expect(isSuperAdmin('\u00A0kim@example.test')).toBe(false);
  });
});

run('one address in other capitals (real database)', () => {
  let universeId = '';
  let playUri = '';
  const signsIn = (sub: string, email: string) => {
    (validateAccessToken as jest.Mock).mockResolvedValue({ sub, email, name: 'Someone' });
    return exchangeOidcAccessToken('token');
  };
  const enter = async (sub: string, email: string) => {
    (authenticateRequest as jest.Mock).mockResolvedValue({ isAuthenticated: true, identifier: sub, email });
    const url = `http://localhost/api/room/access?userIdentifier=${sub}&accessToken=t&playUri=${encodeURIComponent(playUri)}`;
    return (await roomAccess(new NextRequest(url, { headers: { Authorization: process.env.ADMIN_API_TOKEN as string } }))).json();
  };
  const account = (uuid: string) => prisma.user.findUnique({ where: { uuid }, select: { id: true, email: true } });

  beforeAll(async () => {
    process.env.ADMIN_API_TOKEN = 'test-token';
    const owner = await prisma.user.create({ data: { uuid: `keeper-${tag}`, email: ADMIN, name: 'Keeper' } });
    const universe = await prisma.universe.create({ data: { slug: `caps-${tag}`, name: 'Capitals', ownerId: owner.id, isPublic: true } });
    universeId = universe.id;
    const world = await prisma.world.create({ data: { universeId, slug: 'hq', name: 'HQ', isPublic: true } });
    await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby', isPublic: true } });
    playUri = `http://play.test/@/caps-${tag}/hq/lobby`;
  });

  afterAll(async () => {
    if (universeId) await prisma.universe.deleteMany({ where: { id: universeId } });
    await prisma.user.deleteMany({ where: { uuid: { endsWith: tag } } });
    await prisma.$disconnect();
  });

  it('answers a second sign-in with an address in other capitals as with the same capitals', async () => {
    await expect(signsIn(`intruder-${tag}`, OTHER_CAPITALS)).rejects.toMatchObject({ status: 409 });
    expect(await account(`intruder-${tag}`)).toBeNull();
  });

  it('lets the account itself change the capitals of its address', async () => {
    await signsIn(`keeper-${tag}`, OTHER_CAPITALS);
    expect((await account(`keeper-${tag}`))?.email).toBe(OTHER_CAPITALS);
    await signsIn(`keeper-${tag}`, ADMIN);
    expect((await account(`keeper-${tag}`))?.email).toBe(ADMIN);
  });

  it('keeps accounts that already differ only in capitals signing in as before', async () => {
    await prisma.user.create({ data: { uuid: `old-a-${tag}`, email: `Pair-${tag}@example.test` } });
    await prisma.user.create({ data: { uuid: `old-b-${tag}`, email: `pair-${tag}@example.test` } });
    await expect(signsIn(`old-a-${tag}`, `Pair-${tag}@example.test`)).resolves.toMatchObject({ version: 2 });
    await expect(signsIn(`old-b-${tag}`, `pair-${tag}@example.test`)).resolves.toMatchObject({ version: 2 });
  });

  it('lets a new player in from the game when the address is already in use', async () => {
    const answer = await enter(`player-${tag}`, OTHER_CAPITALS);
    expect(answer.status).toBe('ok');
    expect(answer.email ?? null).toBeNull();
    expect((await account(`player-${tag}`))?.email).toBeNull();
    // The next entry finds the account with no address and still leaves it off
    await enter(`player-${tag}`, OTHER_CAPITALS);
    expect((await account(`player-${tag}`))?.email).toBeNull();
  });

  const asToken = async (sub: string, email: string) => {
    (validateAccessToken as jest.Mock).mockResolvedValue({ sub, email, name: 'Someone' });
    return (await configs(new NextRequest('http://localhost/api/bots/configuration', { headers: { Authorization: 'Bearer sign-in' } }))).status;
  };
  describe('the account of a sign-in token', () => {
    const before = process.env.SUPER_ADMINS;
    beforeAll(() => { process.env.SUPER_ADMINS = `${ADMIN},nobody-${tag}@example.test`; });
    afterAll(() => { process.env.SUPER_ADMINS = before; });
    it('is the one of its subject', async () => {
      expect(await asToken(`keeper-${tag}`, ADMIN)).toBe(200);
      expect(await asToken(`plain-${tag}`, `plain-${tag}@example.test`)).not.toBe(200);
    });
    it('is another one for another subject, address in other capitals', async () => {
      expect(await asToken(`caps1-${tag}`, OTHER_CAPITALS)).not.toBe(200);
    });
    it('is another one for another subject, same address', async () => {
      expect(await asToken(`same-${tag}`, ADMIN)).not.toBe(200);
    });
    it('enters a room when the address is already in use', async () => {
      const answer = await enter(`roomsame-${tag}`, ADMIN);
      expect(answer.status).toBe('ok');
      expect((await account(`roomsame-${tag}`))?.email ?? null).toBeNull();
    });
    it('keeps one holder of an address when several sign in at once', async () => {
      await Promise.allSettled(['Race', 'rAce', 'raCe', 'racE', 'RACE', 'race'].map((r, n) => signsIn(`race${n}-${tag}`, `${r}-${tag}@example.test`)));
      expect(await prisma.user.count({ where: { uuid: { startsWith: 'race', endsWith: tag }, email: { not: null } } })).toBe(1);
    });
    it('is found by subject, not by address', async () => {
      const answer = await enter(ADMIN, `other-${tag}@example.test`);
      expect(answer.userId).not.toBe((await account(`keeper-${tag}`))?.id);
    });
    it('is found by subject when subject and address read alike', async () => {
      const answer = await enter(ADMIN, ADMIN);
      expect(answer.status).toBe('ok');
      expect(answer.userId).not.toBe((await account(`keeper-${tag}`))?.id);
    });
    it('still finds the account whose subject is its address', async () => {
      const email = `own-${tag}@example.test`;
      const kept = await prisma.user.create({ data: { uuid: email, email } });
      expect((await enter(email, email)).userId).toBe(kept.id);
      await prisma.user.delete({ where: { id: kept.id } });
    });
  });
  it('still keeps the address of a new player nobody else has', async () => {
    const answer = await enter(`fresh-${tag}`, `Fresh-${tag}@example.test`);
    expect(answer.email).toBe(`Fresh-${tag}@example.test`);
    expect((await account(`fresh-${tag}`))?.email).toBe(`Fresh-${tag}@example.test`);
  });
});

/**
 * Captured from the unchanged #1123 handler. Compare the serialized response, not just the allow/deny
 * decision. The player, room, textures and roles are fixtures. The room and role rules run normally.
 */
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/room/access/route';
import { prisma } from '@/lib/db';
import { authenticateRequest } from '@/lib/oidc';
import { brickIsHereFor } from '@/lib/brick-visit';
import { BUILT_IN_ROLES } from '@/lib/roles';
import { notifyRoomAccess } from '@/lib/discord';
import { resolveCompanionTexture, resolveTextureUrls } from '@/lib/avatar-catalog-validator';

jest.mock('@/lib/db', () => ({
  prisma: {
    user: { findFirst: jest.fn(), update: jest.fn() },
    world: { findFirst: jest.fn() },
    room: { findFirst: jest.fn() },
    ban: { findFirst: jest.fn() },
    worldMember: { findUnique: jest.fn() },
    bot: { findFirst: jest.fn().mockResolvedValue(null) },
    userAvatar: { findUnique: jest.fn().mockResolvedValue(null) },
    visitCard: { findUnique: jest.fn().mockResolvedValue({}) },
    roomAccess: { create: jest.fn().mockResolvedValue({}) },
    role: { findUnique: jest.fn(), findMany: jest.fn() },
    universe: { findUnique: jest.fn() },
    universeMember: { findUnique: jest.fn() },
  },
}));
jest.mock('@/lib/oidc', () => ({ authenticateRequest: jest.fn() }));
jest.mock('@/lib/brick-visit', () => ({ brickIsHereFor: jest.fn() }));
jest.mock('@/lib/guest-brick', () => ({ finishKeptGuestChats: jest.fn() }));
jest.mock('@/lib/discord', () => ({ notifyRoomAccess: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn(), captureException: jest.fn() }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: () => false }));
jest.mock('@/lib/user-outfits', () => ({ currentOutfit: async () => ({ textureIds: ['saved'] }) }));
jest.mock('@/lib/woka-wearable', () => ({
  wearableHere: async () => ({ wearable: true }),
  companionWearableHere: async () => ({ wearable: true }),
}));
jest.mock('@/lib/avatar-catalog-validator', () => ({
  resolveTextureUrls: jest.fn(async (_db, ids: string[]) => ({ valid: true, textures: ids.map(id => ({ id })) })),
  resolveCompanionTexture: jest.fn(async (_db, id) => ({ valid: true, texture: { id } })),
}));

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;
const cardBase = process.env.NEXT_PUBLIC_API_URL;
const brick = 'bot-11111111-2222-4333-8444-555555555555';
const universe = { id: 'u', ownerId: 'owner', isPublic: true, worlds: [{ id: 'garden' }, { id: 'lobby' }] };
const badge = { key: 'host', name: 'Host', color: '#009988', showBadge: false, position: 10 };

type Scenario = {
  actor: 'guest' | 'member' | 'visitor' | 'expired' | 'brick';
  access?: 'private' | 'members' | 'banned' | 'missing';
  elsewhere?: boolean;
  page?: boolean;
};

function enter({ actor, access, elsewhere, page }: Scenario) {
  const account = actor === 'member' || actor === 'visitor' || actor === 'expired';
  const user = account ? {
    id: actor, uuid: 'fixture-' + actor, name: 'Nora', email: 'nora@example.test',
    isGuest: false, matrixChatId: '@nora:example.test', companionTextureId: 'cat',
  } : null;
  const identifier = user?.uuid ?? (actor === 'brick' ? brick : 'guest-id');
  const world = elsewhere ? 'lobby' : 'garden';
  const member = actor === 'member' || actor === 'expired';
  const tags = ['host', 'member'];
  const scope = { allWorlds: false, worldIds: ['garden'] };
  db.user.findFirst.mockResolvedValue(user);
  db.user.update.mockResolvedValue(user);
  (authenticateRequest as jest.Mock).mockResolvedValue(actor === 'expired' ? null : { identifier, isAuthenticated: account });
  (brickIsHereFor as jest.Mock).mockResolvedValue(actor === 'brick');
  db.universe.findUnique.mockResolvedValue(universe);
  db.world.findFirst.mockResolvedValue({ id: world, isPublic: access !== 'members', universeId: universe.id, universe });
  db.room.findFirst.mockResolvedValue(access === 'missing' ? null : { id: 'room', isPublic: !['private', 'banned'].includes(access ?? '') });
  db.ban.findFirst.mockResolvedValue(access === 'banned' || access === 'missing' ? { reason: 'Fixture' } : null);
  db.worldMember.findUnique.mockImplementation(async ({ where: { userId_worldId: key } }) =>
    member && key.userId === user?.id && key.worldId === 'garden' ? { tags } : null,
  );
  db.universeMember.findUnique.mockResolvedValue(member ? {
    ...scope, roles: [{ ...scope, role: { ...badge, id: 'host', permissions: BigInt(128) } }],
  } : null);
  db.role.findUnique.mockImplementation(async ({ where }) => BUILT_IN_ROLES.find(role => role.key === where.universeId_key.key));
  db.role.findMany.mockImplementation(async ({ where }) => where.key.in ? BUILT_IN_ROLES : [badge]);
  const query = new URLSearchParams({
    userIdentifier: identifier, playUri: 'https://play.example.test/@/demo/' + world + '/room',
    characterTextureIds: 'sent', companionTextureId: 'fox', name: 'Visitor',
  });
  if (account) query.set('accessToken', 'fixture');
  if (page) query.set('recordVisit', '0');
  return GET(new NextRequest('https://orbit.example.test/api/room/access?' + query, {
    headers: { Authorization: process.env.ADMIN_API_TOKEN as string },
  }));
}

beforeAll(() => { process.env.NEXT_PUBLIC_API_URL = 'https://orbit.example.test'; });
afterAll(() => {
  if (cardBase === undefined) delete process.env.NEXT_PUBLIC_API_URL;
  else process.env.NEXT_PUBLIC_API_URL = cardBase;
});
beforeEach(() => { jest.clearAllMocks(); });

const cases: [string, Scenario][] = [
  ['guest', { actor: 'guest' }],
  ['member', { actor: 'member' }],
  ['page load', { actor: 'member', page: true }],
  ['non-member', { actor: 'visitor' }],
  ['ban wins before private room check', { actor: 'member', access: 'banned' }],
  ['missing room wins before ban', { actor: 'visitor', access: 'missing' }],
  ['members only', { actor: 'guest', access: 'members' }],
  ['private room', { actor: 'visitor', access: 'private' }],
  ['placed Brick', { actor: 'brick', access: 'private' }],
  ['member in their world', { actor: 'member', access: 'private' }],
  ['member outside their world', { actor: 'member', access: 'private', elsewhere: true }],
  ['expired token', { actor: 'expired' }],
];
it.each(cases)('keeps the wire answer for %s', async (_name, scenario) => {
  const response = await enter(scenario);
  expect({
    status: response.status,
    body: await response.text(),
    visits: db.roomAccess.create.mock.calls.length,
    notes: (notifyRoomAccess as jest.Mock).mock.calls.length,
  }).toMatchSnapshot();
});

function stages(response: Response) {
  const metrics = response.headers.get('Server-Timing')?.split(', ') ?? [];
  for (const metric of metrics) expect(metric).toMatch(/^[a-z]+;dur=\d+\.\d$/);
  return metrics.map(metric => metric.split(';')[0]);
}

it('times only the completed steps and the total, even across concurrent requests', async () => {
  const [normal, invalid] = await Promise.all([
    enter({ actor: 'member' }),
    GET(new NextRequest('https://orbit.example.test/api/room/access')),
  ]);
  expect(stages(normal)).toEqual(['auth', 'account', 'access', 'appearance', 'visit', 'roles', 'total']);
  expect(invalid.status).toBe(401);
  expect(stages(invalid)).toEqual(['total']);
});

it('stops at the ban before any private reads, including for an otherwise valid member', async () => {
  const response = await enter({ actor: 'member', access: 'banned' });
  expect(stages(response)).toEqual(['auth', 'account', 'total']);
  expect(db.worldMember.findUnique).not.toHaveBeenCalled();
  expect(db.userAvatar.findUnique).not.toHaveBeenCalled();
  expect(db.visitCard.findUnique).not.toHaveBeenCalled();
  expect(resolveTextureUrls).not.toHaveBeenCalled();
  expect(db.role.findUnique).not.toHaveBeenCalled();
  expect(db.role.findMany).not.toHaveBeenCalled();
});

it('starts each independent read before its sibling completes, without testing wall time', async () => {
  const started: string[] = [];
  db.userAvatar.findUnique.mockImplementationOnce(async () => {
    await Promise.resolve();
    if (db.visitCard.findUnique.mock.calls.length) started.push('card');
    return null;
  });
  (resolveTextureUrls as jest.Mock).mockImplementationOnce(async () => {
    await Promise.resolve();
    if ((resolveCompanionTexture as jest.Mock).mock.calls.length) started.push('companion');
    return { valid: false, textures: [] };
  });
  db.role.findUnique.mockImplementationOnce(async () => {
    await Promise.resolve();
    if (db.role.findMany.mock.calls.length) started.push('badges');
    return null;
  });
  expect((await enter({ actor: 'member' })).status).toBe(200);
  expect(started).toEqual(['card', 'companion', 'badges']);
});

it('keeps the first catalog error when both reads fail', async () => {
  (resolveTextureUrls as jest.Mock).mockRejectedValueOnce(new Error('texture'));
  (resolveCompanionTexture as jest.Mock).mockRejectedValueOnce(new Error('companion'));
  const response = await enter({ actor: 'guest' });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ details: 'texture' });
  expect(db.roomAccess.create).not.toHaveBeenCalled();
});

it('still returns the outfit and permissions when the optional card and badges fail', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    db.visitCard.findUnique.mockRejectedValueOnce(new Error('card'));
    db.role.findMany.mockRejectedValueOnce(new Error('badges'));
    const response = await enter({ actor: 'member' });
    expect(await response.json()).toMatchObject({
      status: 'ok', characterTextureIds: ['saved'], visitCardUrl: null, canEdit: true, roles: [],
    });
  } finally {
    log.mockRestore();
  }
});

it('still returns the viewer’s badges when permissions fall back to verified tags', async () => {
  db.role.findUnique.mockRejectedValueOnce(new Error('permissions'));
  const response = await enter({ actor: 'member' });
  expect(await response.json()).toMatchObject({ status: 'ok', canEdit: false, roles: [{ key: 'host' }] });
});

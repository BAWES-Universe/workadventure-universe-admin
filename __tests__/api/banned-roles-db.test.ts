/**
 * A current ban takes a built-in Admin's role permissions where it reaches, on real PostgreSQL: the world it names, or
 * the whole universe for a ban from the universe or from everywhere.
 */
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { NextRequest } from 'next/server';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
jest.mock('@/lib/db', () => ({ get prisma() { return prisma; } }));

let session: { id: string; uuid: string; email: null; isSuperAdmin: boolean } | null = null;
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => session) }));

import { GET as members } from '@/app/api/admin/universes/[id]/members/route';
import { DELETE as removeMember } from '@/app/api/admin/universes/[id]/members/[userId]/route';
import { POST as invite } from '@/app/api/admin/universes/[id]/invitations/route';
import { GET as worldsToInviteInto } from '@/app/api/admin/users/[id]/worlds/route';
import { accessFor, accessForMany, worldsAllowing } from '@/lib/role-access';
import { canManageBots, canManageThisBot } from '@/lib/bot-permissions';
import { ADMIN_KEY, ensureBuiltInRoles } from '@/lib/roles';
import { joinUniverse } from '@/lib/universe-members';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('a banned admin on PostgreSQL', () => {
  const tag = randomUUID().slice(0, 8);
  const users = { owner: '', admin: '', victim: '', second: '' };
  const worlds = { a: '', b: '' };
  let universeId = '';
  let roomId = '';

  const request = (body?: unknown) =>
    new NextRequest('http://orbit.test/x', body ? { method: 'POST', body: JSON.stringify(body) } : {});
  const params = <T extends Record<string, string>>(values: T) => ({ params: Promise.resolve(values) });

  beforeAll(async () => {
    for (const who of Object.keys(users) as Array<keyof typeof users>) {
      users[who] = (await prisma.user.create({ data: { uuid: `ban-${who}-${tag}`, name: who, email: `${who}-${tag}@example.test` } })).id;
    }
    universeId = (await prisma.universe.create({ data: { name: 'U', slug: `ban-u-${tag}`, ownerId: users.owner, isPublic: true } })).id;
    for (const key of ['a', 'b'] as const) {
      worlds[key] = (await prisma.world.create({ data: { name: `world-${key}`, slug: key, universeId, isPublic: true } })).id;
    }
    roomId = (await prisma.room.create({ data: { name: 'room', slug: 'room', worldId: worlds.a, isPublic: false } })).id;
    await ensureBuiltInRoles(prisma, universeId);
    const admin = await prisma.role.findUniqueOrThrow({ where: { universeId_key: { universeId, key: ADMIN_KEY } } });
    const everywhere = { allWorlds: true, worldIds: [] };
    await joinUniverse(prisma, { universeId, userId: users.admin, worlds: everywhere, roles: [{ roleId: admin.id, scope: everywhere }] });
    await joinUniverse(prisma, { universeId, userId: users.victim, worlds: { allWorlds: false, worldIds: [worlds.a] }, roles: [] });
    session = { id: users.admin, uuid: `ban-admin-${tag}`, email: null, isSuperAdmin: false };
  });

  afterEach(async () => {
    await prisma.ban.deleteMany({ where: { userId: users.admin } });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users) } } });
    await prisma.$disconnect();
  });

  const holds = async () => {
    const access = (await accessFor(prisma, universeId, { id: users.admin }))!;
    const many = (await accessForMany(prisma, [universeId], { id: users.admin })).get(universeId)!;
    expect(worldsAllowing(many, 'INVITE_AND_REMOVE')).toEqual(worldsAllowing(access, 'INVITE_AND_REMOVE'));
    const bot = { id: 'bot', createdById: users.admin, roomId, ownerId: null, deletedAt: null };
    return {
      invites: worldsAllowing(access, 'INVITE_AND_REMOVE'),
      bricks: await canManageBots(users.admin, roomId),
      ownBrick: await canManageThisBot(users.admin, null, bot, { creatorPasses: true }),
    };
  };
  const offersWorldA = async () =>
    JSON.stringify((await (await worldsToInviteInto(request(), params({ id: users.second }))).json()).worlds).includes('world-a');
  // Each of these would change something if it were let through
  const tries = async () => ({
    remove: (await removeMember(request(), params({ id: universeId, userId: users.victim }))).status,
    invite: (await invite(request({ userId: users.second, roleIds: [], worlds: { allWorlds: true } }), params({ id: universeId }))).status,
    seesEmails: JSON.stringify(await (await members(request(), params({ id: universeId }))).json()).includes(`victim-${tag}@`),
    worldA: await offersWorldA(),
  });

  it('holds everything with no ban', async () => {
    expect(await holds()).toEqual({ invites: 'all', bricks: true, ownBrick: true });
    expect(await offersWorldA()).toBe(true);
  });

  it('loses the world a ban names, and whatever reaches every world', async () => {
    await prisma.ban.create({ data: { userId: users.admin, worldId: worlds.a } });
    expect(await holds()).toEqual({ invites: [worlds.b], bricks: false, ownBrick: false });
    expect(await tries()).toEqual({ remove: 403, invite: 403, seesEmails: true, worldA: false });
  });

  it.each(['the universe', 'everywhere'])('loses everything on a ban from %s', async (reach) => {
    await prisma.ban.create({ data: { userId: users.admin, universeId: reach === 'everywhere' ? null : universeId } });
    expect(await holds()).toEqual({ invites: [], bricks: false, ownBrick: false });
    expect(await tries()).toEqual({ remove: 403, invite: 403, seesEmails: false, worldA: false });
  });
});

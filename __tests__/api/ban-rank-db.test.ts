/**
 * Who can ban whom, on real PostgreSQL: somebody with a role is banned only from above it, a super admin from any rank,
 * and the universe's owner never.
 */
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { NextRequest } from 'next/server';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
jest.mock('@/lib/db', () => ({ get prisma() { return prisma; } }));

let session: { id: string; uuid: string; email: null; isSuperAdmin: boolean } | null = null;
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => session) }));

import { POST as gameBan } from '@/app/api/ban/route';
import { POST as safety } from '@/app/api/admin/worlds/[id]/safety/route';
import { ADMIN_KEY, ensureBuiltInRoles } from '@/lib/roles';
import { joinUniverse } from '@/lib/universe-members';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('who can ban whom on PostgreSQL', () => {
  const tag = randomUUID().slice(0, 8);
  const users = { owner: '', admin: '', second: '' };
  const worlds = { a: '', b: '' };
  let universeId = '';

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
    await ensureBuiltInRoles(prisma, universeId);
    const admin = await prisma.role.findUniqueOrThrow({ where: { universeId_key: { universeId, key: ADMIN_KEY } } });
    const everywhere = { allWorlds: true, worldIds: [] };
    await joinUniverse(prisma, { universeId, userId: users.admin, worlds: everywhere, roles: [{ roleId: admin.id, scope: everywhere }] });
    session = { id: users.admin, uuid: `ban-admin-${tag}`, email: null, isSuperAdmin: false };
  });

  afterEach(async () => {
    await prisma.ban.deleteMany({ where: { userId: users.admin } });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users) } } });
    await prisma.$disconnect();
  });

  it('lets a role be banned only from above it', async () => {
    const lower = (await prisma.user.create({ data: { uuid: `ban-lower-${tag}`, name: 'lower' } })).id;
    const role = await prisma.role.create({ data: { universeId, key: 'bouncer', name: 'Bouncer', position: 5 } });
    const everywhere = { allWorlds: true, worldIds: [] };
    await joinUniverse(prisma, { universeId, userId: lower, worlds: everywhere, roles: [{ roleId: role.id, scope: everywhere }] });
    process.env.ADMIN_API_TOKEN = 'game-token';
    const fromGame = async (banner: string, target: string) =>
      (
        await gameBan(
          new NextRequest('http://orbit.test/api/ban', {
            method: 'POST',
            headers: { Authorization: 'game-token' },
            body: JSON.stringify({ uuidToBan: `ban-${target}-${tag}`, byUserUuid: `ban-${banner}-${tag}`, playUri: `http://play.test/@/ban-u-${tag}/b/room` }),
          }),
        )
      ).status;
    const banned = (userId: string) => prisma.ban.count({ where: { userId } });

    expect([await fromGame('lower', 'admin'), await fromGame('lower', 'owner'), await banned(users.admin)]).toEqual([403, 403, 0]);
    // Somebody with no role of their own is anybody's to ban, and an Admin outranks the Bouncer
    expect([await fromGame('lower', 'second'), await fromGame('admin', 'lower')]).toEqual([200, 200]);
    await prisma.ban.deleteMany({ where: { userId: { in: [users.second, lower] } } });

    // Orbit's own ban button follows the same rule between two admins
    const other = (await prisma.user.create({ data: { uuid: `ban-other-${tag}`, name: 'other' } })).id;
    const admin = await prisma.role.findUniqueOrThrow({ where: { universeId_key: { universeId, key: ADMIN_KEY } } });
    await joinUniverse(prisma, { universeId, userId: other, worlds: everywhere, roles: [{ roleId: admin.id, scope: everywhere }] });
    const fromOrbit = (await safety(request({ action: 'ban', person: other, duration: '1d' }), params({ id: worlds.b }))).status;
    expect([fromOrbit, await banned(other)]).toEqual([403, 0]);
    await prisma.user.deleteMany({ where: { id: { in: [lower, other] } } });
  });

  it('lets a super admin ban an Admin from the game, and never the owner', async () => {
    const platform = (await prisma.user.create({ data: { uuid: `ban-platform-${tag}`, name: 'platform', email: `platform-${tag}@example.test` } })).id;
    const before = process.env.SUPER_ADMINS;
    process.env.SUPER_ADMINS = `platform-${tag}@example.test`;
    process.env.ADMIN_API_TOKEN = 'game-token';
    const ban = async (target: string) =>
      (
        await gameBan(
          new NextRequest('http://orbit.test/api/ban', {
            method: 'POST',
            headers: { Authorization: 'game-token' },
            body: JSON.stringify({ uuidToBan: `ban-${target}-${tag}`, byUserUuid: `ban-platform-${tag}`, playUri: `http://play.test/@/ban-u-${tag}/b/room` }),
          }),
        )
      ).status;

    expect([await ban('owner'), await prisma.ban.count({ where: { userId: users.owner } }), await ban('admin')]).toEqual([403, 0, 200]);
    process.env.SUPER_ADMINS = before;
    if (before === undefined) delete process.env.SUPER_ADMINS;
    await prisma.user.delete({ where: { id: platform } });
  });
});

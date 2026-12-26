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
import { POST as gameBan } from '@/app/api/ban/route';
import { POST as safety } from '@/app/api/admin/worlds/[id]/safety/route';
import { lendAccess, lendAccessMany } from '@/lib/ai-key-lend';
import { credentialsForBot } from '@/lib/bot-ai-credentials';
import { checkKeyForBot } from '@/lib/ai-key-pay';
import { flag } from '@/lib/permissions';
import { bricksOfRoom, dropHomesWithoutAccess, homedBricksForRoom } from '@/lib/brick-home';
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

  it('lends nothing from a world they are banned from', async () => {
    const lends = async () => [await lendAccess(users.admin, universeId), [...(await lendAccessMany([users.admin, users.owner], universeId))].length];
    expect(await lends()).toEqual(['manage', 2]);

    // Banned from one world, their roles still work in the other; from the universe, nowhere
    await prisma.ban.create({ data: { userId: users.admin, worldId: worlds.a } });
    expect(await lends()).toEqual(['manage', 2]);
    await prisma.ban.create({ data: { userId: users.admin, worldId: worlds.b } });
    expect(await lends()).toEqual([null, 1]);
    await prisma.ban.deleteMany({ where: { userId: users.admin } });
    await prisma.ban.create({ data: { userId: users.admin, universeId } });
    expect(await lends()).toEqual([null, 1]);
  });

  it('keeps a Brick’s home through a ban, and the Brick out of the room meanwhile', async () => {
    const bot = await prisma.bot.create({ data: { name: 'Homed', ownerId: users.admin, behaviorConfig: {} } });
    await prisma.brickHome.create({ data: { botId: bot.id, roomId, placedById: users.admin, behaviorType: 'idle', behaviorConfig: {} } });
    const url = `http://play.test/@/ban-u-${tag}/a/room`;
    const there = async () => (await homedBricksForRoom(url)).length;
    const listed = async () => (await bricksOfRoom(url, users.owner))!.here.length;
    expect([await there(), await listed()]).toEqual([1, 1]);

    const ban = await prisma.ban.create({ data: { userId: users.admin, worldId: worlds.a, expiresAt: new Date(Date.now() + 3_600_000) } });
    expect([await there(), await listed(), await dropHomesWithoutAccess(roomId), await prisma.brickHome.count({ where: { botId: bot.id } })]).toEqual([0, 0, 0, 1]);

    await prisma.ban.delete({ where: { id: ban.id } });
    expect(await there()).toBe(1);
    await prisma.bot.delete({ where: { id: bot.id } });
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

  it('leaves a room Brick on a banned person’s AI key, with Universe AI standing in meanwhile', async () => {
    const provider = (id: string, extra: object) =>
      prisma.botsAiProvider.create({ data: { providerId: `${id}-${tag}`, name: id, type: 'openai', enabled: true, model: 'gpt-5-mini', ...extra } });
    const before = await prisma.botsAiProvider.findFirst({ where: { isDefault: true } });
    const platform = before ?? (await provider('platform', { isDefault: true }));
    const key = await provider('user-key', { ownerId: users.admin });
    await prisma.aiKeyLend.create({ data: { providerId: key.providerId, universeId } });
    const bot = await prisma.bot.create({ data: { name: 'Lent', roomId, createdById: users.admin, aiProviderRef: key.providerId, behaviorConfig: {} } });
    const servedBy = async () => {
      const answer = await credentialsForBot(bot.id);
      const body = answer.status === 200 && 'source' in answer.body ? answer.body : null;
      return [body?.source, body && 'standingInFor' in body ? body.standingInFor : undefined, (await prisma.bot.findUniqueOrThrow({ where: { id: bot.id } })).aiProviderRef];
    };
    expect(await servedBy()).toEqual(['own-key', undefined, key.providerId]);

    const ban = await prisma.ban.create({ data: { userId: users.admin, worldId: worlds.a } });
    expect(await servedBy()).toEqual(['universe-ai', key.providerId, key.providerId]);

    // "Stop replying" holds through a ban too: nothing goes to another AI
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { ifDown: 'stop' } });
    expect(await servedBy()).toEqual(['resting', undefined, key.providerId]);

    await prisma.ban.delete({ where: { id: ban.id } });
    expect(await servedBy()).toEqual(['own-key', undefined, key.providerId]);
    await prisma.bot.delete({ where: { id: bot.id } });
    await prisma.botsAiProvider.deleteMany({ where: { providerId: { in: [key.providerId, ...(before ? [] : [platform.providerId])] } } });
  });

  it('keeps a banned owner’s key on a Brick in a room only chosen roles enter', async () => {
    const admin = await prisma.role.findUniqueOrThrow({ where: { universeId_key: { universeId, key: ADMIN_KEY } } });
    const bouncer = await prisma.role.create({ data: { universeId, key: 'keeper', name: 'Keeper', position: 6, permissions: BigInt(flag('MANAGE_BOTS')).toString() } });
    const keeper = (await prisma.user.create({ data: { uuid: `ban-keeper-${tag}`, name: 'keeper' } })).id;
    const onlyA = { allWorlds: false, worldIds: [worlds.a] };
    await joinUniverse(prisma, { universeId, userId: keeper, worlds: onlyA, roles: [{ roleId: bouncer.id, scope: onlyA }] });
    const gated = await prisma.room.create({ data: { name: 'gated', slug: 'gated', worldId: worlds.a, isPublic: false, enterRoleIds: [bouncer.id] } });
    const key = await prisma.botsAiProvider.create({ data: { providerId: `keeper-key-${tag}`, name: 'keeper', type: 'openai', enabled: true, model: 'gpt-5-mini', ownerId: keeper, ifDown: 'stop' } });
    await prisma.aiKeyLend.create({ data: { providerId: key.providerId, universeId } });
    const bot = await prisma.bot.create({ data: { name: 'Gated', roomId: gated.id, createdById: keeper, aiProviderRef: key.providerId, behaviorConfig: {} } });
    const verdict = () => checkKeyForBot({ keyId: key.providerId, keyOwnerId: keeper, bot: { id: bot.id, createdById: keeper, roomId: gated.id, ownerId: null, deletedAt: null } });
    expect(await verdict()).toEqual({ ok: true, lendModels: null });

    await prisma.ban.create({ data: { userId: keeper, worldId: worlds.a } });
    expect(await verdict()).toEqual({ ok: false, reason: 'no-access', banned: true });
    await credentialsForBot(bot.id);
    expect((await prisma.bot.findUniqueOrThrow({ where: { id: bot.id } })).aiProviderRef).toBe(key.providerId);

    // Without the role the room needs, it is access lost, ban or no ban
    await prisma.room.update({ where: { id: gated.id }, data: { enterRoleIds: [admin.id] } });
    expect(await verdict()).toEqual({ ok: false, reason: 'no-access' });

    await prisma.bot.delete({ where: { id: bot.id } });
    await prisma.botsAiProvider.delete({ where: { providerId: key.providerId } });
    await prisma.room.delete({ where: { id: gated.id } });
    await prisma.user.delete({ where: { id: keeper } });
  });

  it('lets somebody banned from a private universe take themselves out of it', async () => {
    await prisma.universe.update({ where: { id: universeId }, data: { isPublic: false } });
    await prisma.ban.create({ data: { userId: users.admin, universeId } });
    expect((await members(request(), params({ id: universeId }))).status).toBe(404);
    expect((await removeMember(request(), params({ id: universeId, userId: users.victim }))).status).toBe(404);
    expect((await removeMember(request(), params({ id: universeId, userId: users.admin }))).status).toBe(200);
    expect(await prisma.universeMember.count({ where: { universeId, userId: users.admin } })).toBe(0);
  });
});

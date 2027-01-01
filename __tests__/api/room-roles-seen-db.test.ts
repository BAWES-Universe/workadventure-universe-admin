/**
 * Who may ask where someone is before taking their role away, and which roles a room's answers name. Against a real
 * database, like universe-roles-db.test.ts:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/room-roles-seen-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/woka-avatar', () => ({ withWokas: jest.fn(async (records: unknown[]) => records) }));
jest.mock('@/lib/push-messages', () => ({ notifyInvitation: jest.fn(), notifyRoleGiven: jest.fn() }));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { fromKeys } from '@/lib/permissions';
import { ensureBuiltInRoles } from '@/lib/roles';
import { joinUniverse } from '@/lib/universe-members';
import { GET as askToTakeRole } from '@/app/api/admin/universes/[id]/members/[userId]/roles/[roleId]/route';
import { PATCH as saveRoom } from '@/app/api/admin/rooms/[id]/route';
import { GET as listRooms } from '@/app/api/admin/rooms/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const session = getSessionUser as jest.Mock;

const tag = randomUUID().slice(0, 8);
const people: Record<string, string> = {};
const role: Record<string, string> = {};
let universeId = '';
let worldA = '';
let worldB = '';

const signIn = (who: string) =>
  session.mockResolvedValue({ id: people[who], uuid: who, email: `${who}-${tag}@example.test`, name: who, tags: [], isSuperAdmin: false });

async function ask(who: string, query = '') {
  signIn(who);
  const response = await askToTakeRole(new NextRequest(`http://localhost/api?${query}`), {
    params: Promise.resolve({ id: universeId, userId: people.sat, roleId: role.usher }),
  });
  return { status: response.status, body: await response.json() };
}

run('who is told about rooms kept to roles (real database)', () => {
  let vault = '';

  beforeAll(async () => {
    for (const who of ['owner', 'giver', 'senior', 'sat', 'editor']) {
      const user = await prisma.user.create({ data: { uuid: `${who}-${tag}`, email: `${who}-${tag}@example.test`, name: who } });
      people[who] = user.id;
    }
    universeId = (await prisma.universe.create({ data: { slug: `seen-${tag}`, name: 'Seen', ownerId: people.owner, isPublic: false } })).id;
    worldA = (await prisma.world.create({ data: { universeId, slug: 'a', name: 'A' } })).id;
    worldB = (await prisma.world.create({ data: { universeId, slug: 'b', name: 'B' } })).id;
    await ensureBuiltInRoles(prisma, universeId);
    const custom = async (key: string, position: number, more: { showBadge?: boolean; permissions?: bigint } = {}) =>
      (role[key] = (await prisma.role.create({ data: { universeId, key, name: key, position, ...more } })).id);
    await custom('giver', 20, { permissions: fromKeys(['GIVE_ROLES']) });
    await custom('senior', 15);
    await custom('usher', 11);
    await custom('quiet', 9, { showBadge: false });

    const all = { allWorlds: true, worldIds: [] };
    const onlyA = { allWorlds: false, worldIds: [worldA] };
    const both = { allWorlds: false, worldIds: [worldA, worldB] };
    await joinUniverse(prisma, { universeId, userId: people.giver, worlds: all, roles: [{ roleId: role.giver, scope: onlyA }] });
    await joinUniverse(prisma, { universeId, userId: people.senior, worlds: all, roles: [{ roleId: role.senior, scope: all }] });
    await joinUniverse(prisma, { universeId, userId: people.sat, worlds: both, roles: [{ roleId: role.usher, scope: both }] });
    await joinUniverse(prisma, { universeId, userId: people.editor, worlds: onlyA, roles: [] });
    await prisma.worldMember.update({ where: { userId_worldId: { userId: people.editor, worldId: worldA } }, data: { tags: ['editor', 'member'] } });
    vault = (await prisma.room.create({ data: { worldId: worldA, slug: 'vault', name: 'Vault', isPublic: false, enterRoleIds: [role.quiet, role.usher] } })).id;
  });

  afterAll(async () => {
    await prisma.universe.deleteMany({ where: { id: universeId } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(people) } } });
    await prisma.$disconnect();
  });

  it('does not say where someone is to a higher role that may not take the role away', async () => {
    expect((await ask('senior')).status).toBe(403);
    expect((await ask('senior', `keepWorlds=${worldA}`)).status).toBe(403);
    // Gives roles in world A only: may ask about a change that takes the role out of A, not out of B
    expect((await ask('giver')).status).toBe(403);
    expect((await ask('giver', `keepWorlds=${worldA}`)).status).toBe(403);
    expect((await ask('giver', `keepWorlds=${worldB}`)).status).toBe(200);
    expect((await ask('owner')).status).toBe(200);
    // Keeping what it already has closes nothing
    expect(await ask('senior', `keepWorlds=${worldA},${worldB}`)).toEqual({ status: 200, body: { rooms: [], others: 0 } });
  });

  it('never names a role with a hidden badge back from a room save or a room list', async () => {
    const save = async (who: string, name: string) => {
      signIn(who);
      const response = await saveRoom(new NextRequest('http://localhost/api', { method: 'PATCH', body: JSON.stringify({ name }) }), {
        params: Promise.resolve({ id: vault }),
      });
      return { status: response.status, body: await response.json() };
    };
    const saved = await save('editor', 'Strongroom');
    expect(saved.status).toBe(200);
    expect(saved.body.enterRoleIds).toEqual([role.usher]);
    expect((await save('owner', 'Vault')).body.enterRoleIds).toEqual([role.quiet, role.usher]);

    signIn('owner');
    const listed = await (await listRooms(new NextRequest(`http://localhost/api?worldId=${worldA}`))).json();
    expect(listed.rooms.map((room: { id: string }) => room.id)).toContain(vault);
    expect(JSON.stringify(listed)).not.toContain('enterRoleIds');
  });

  it('does not let a page left open put an old list of roles back', async () => {
    const save = async (enterRoleIds: string[], loaded?: { enterRoleIds: string[] }) => {
      signIn('editor');
      const response = await saveRoom(new NextRequest('http://localhost/api', { method: 'PATCH', body: JSON.stringify({ enterRoleIds, loaded }) }), {
        params: Promise.resolve({ id: vault }),
      });
      return response.status;
    };
    const list = async () => (await prisma.room.findUniqueOrThrow({ where: { id: vault } })).enterRoleIds.sort();
    // A role offered while the page was open is no longer offered when the editor saves.
    const temporary = await prisma.role.create({ data: { universeId, key: 'temporary', name: 'Temporary', position: 13, showBadge: true } });
    const loaded = { enterRoleIds: [role.usher] };
    await prisma.role.update({ where: { id: temporary.id }, data: { showBadge: false } });
    expect(await save([temporary.id], loaded)).toBe(400);
    expect(await list()).toEqual([role.quiet, role.usher].sort());
    await prisma.role.delete({ where: { id: temporary.id } });
    expect(await save([temporary.id], loaded)).toBe(400);
    expect(await list()).toEqual([role.quiet, role.usher].sort());
    // The editor's page does not show the hidden-badge role, so it loaded only the other one
    expect(await save([role.usher, role.senior], { enterRoleIds: [role.usher] })).toBe(200);
    const now = [role.quiet, role.usher, role.senior].sort();
    expect(await list()).toEqual(now);
    expect(await save([role.usher], { enterRoleIds: [role.usher] })).toBe(409);
    expect(await save([role.usher])).toBe(409);
    expect(await list()).toEqual(now);
    expect(await save([role.usher], { enterRoleIds: [role.senior, role.usher] })).toBe(200);
    expect(await list()).toEqual([role.quiet, role.usher].sort());
  });
});

/**
 * Who sees who visited a place (canSeeVisitors): the universe's owner, and whoever has See visitors there through their
 * roles. It starts where the old rule was (the admin and editor tags), and each universe moves it by ticking roles.
 */
import { EDITOR_DEFAULT_PERMISSIONS, EVERYONE_DEFAULT_PERMISSIONS } from '@/lib/roles';
import { ALL_PERMISSIONS, flag } from '@/lib/permissions';

const SEE = flag('SEE_VISITORS');
const WORLDS = ['hq', 'lab'];
type RoleRow = { id: string; key: string; position: number; permissions: bigint };
let roles: Record<string, RoleRow>;
let universe: { ownerId: string; isPublic: boolean };
// userId -> roles held, each in every world or in the ones listed
let members: Record<string, { key: string; worldIds?: string[] }[]>;
let tagged: { userId: string; worldId: string; tags: string[] }[];
let privateWorlds: string[];
let rooms: { id: string; worldId: string; isPublic: boolean }[];

const role = (key: string, permissions: bigint, position: number): RoleRow => ({ id: `role-${key}`, key, permissions, position });
const worldRow = (id: string) => (WORLDS.includes(id) ? { id, universeId: 'u1', isPublic: !privateWorlds.includes(id), universe } : null);
const roomRow = (room: { isPublic: boolean; worldId: string }) => ({ isPublic: room.isPublic, world: worldRow(room.worldId)! });
const membershipOf = (userId: string) =>
  members[userId]
    ? {
        allWorlds: true,
        worldIds: [],
        roles: members[userId].map((held) => ({ role: roles[held.key], allWorlds: !held.worldIds, worldIds: held.worldIds ?? [] })),
      }
    : null;

jest.mock('@/lib/db', () => ({
  prisma: {
    universe: { findUnique: jest.fn(async ({ where }) => (where.id === 'u1' ? { ...universe, worlds: WORLDS.map((id) => ({ id })) } : null)) },
    world: { findUnique: jest.fn(async ({ where }) => worldRow(where.id)) },
    room: {
      findUnique: jest.fn(async ({ where }) => {
        const found = rooms.find((room) => room.id === where.id);
        return found ? roomRow(found) : null;
      }),
      findMany: jest.fn(async ({ where }) => rooms.filter((room) => !where.worldId || room.worldId === where.worldId).map(roomRow)),
    },
    worldMember: {
      findMany: jest.fn(async ({ where }) => tagged.filter((row) => row.userId === where.userId && (!where.worldId || where.worldId.in.includes(row.worldId)))),
      findUnique: jest.fn(async ({ where }) => tagged.find((row) => row.userId === where.userId_worldId.userId && row.worldId === where.userId_worldId.worldId) ?? null),
    },
    universeMember: { findUnique: jest.fn(async ({ where }) => membershipOf(where.universeId_userId.userId)) },
    role: {
      findUnique: jest.fn(async ({ where }) => roles[where.universeId_key.key] ?? null),
      findMany: jest.fn(async ({ where }) => where.key.in.map((key: string) => roles[key]).filter(Boolean)),
    },
  },
}));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/bot-permissions', () => ({ canManageThisBot: jest.fn(async () => true) }));

import { accessDetailFor, canSeeVisitors, type Viewer } from '@/lib/access-scope';

const sees = (id: string, scope: Parameters<typeof canSeeVisitors>[1]) => canSeeVisitors({ id, isSuperAdmin: false }, scope);
const everywhere = async (id: string) => [await sees(id, { universeId: 'u1' }), await sees(id, { worldId: 'hq' }), await sees(id, { roomId: 'room-hq' })];

beforeEach(() => {
  universe = { ownerId: 'owner', isPublic: true };
  roles = {
    admin: role('admin', ALL_PERMISSIONS, 1_000_000),
    editor: role('editor', EDITOR_DEFAULT_PERMISSIONS, 2),
    member: role('member', BigInt(0), 1),
    everyone: role('everyone', EVERYONE_DEFAULT_PERMISSIONS, 0),
    greeter: role('greeter', SEE, 10),
    boss: role('boss', flag('ADMINISTRATOR'), 11),
    keeper: role('keeper', flag('MANAGE_BOTS'), 12),
  };
  members = {
    admin: [{ key: 'admin' }],
    editor: [{ key: 'editor' }],
    hqEditor: [{ key: 'editor', worldIds: ['hq'] }],
    greeter: [{ key: 'greeter' }],
    boss: [{ key: 'boss' }],
    keeper: [{ key: 'keeper' }],
    plain: [],
  };
  tagged = WORLDS.flatMap((worldId) => Object.keys(members).map((userId) => ({ userId, worldId, tags: ['member'] })));
  privateWorlds = [];
  rooms = [
    { id: 'room-hq', worldId: 'hq', isPublic: true },
    { id: 'room-lab', worldId: 'lab', isPublic: true },
  ];
});

describe('canSeeVisitors', () => {
  it('passes the owner, Admins and Editors, as before, now on the universe page too', async () => {
    for (const id of ['owner', 'admin', 'editor']) expect(await everywhere(id)).toEqual([true, true, true]);
  });

  it('passes a custom role that has See visitors or Administrator', async () => {
    expect(await everywhere('greeter')).toEqual([true, true, true]);
    expect(await everywhere('boss')).toEqual([true, true, true]);
  });

  it('refuses a plain member, a role without it and a stranger', async () => {
    for (const id of ['plain', 'keeper', 'stranger']) expect(await everywhere(id)).toEqual([false, false, false]);
  });

  it('keeps a role limited to some worlds to those worlds', async () => {
    expect(await everywhere('hqEditor')).toEqual([false, true, true]);
    expect(await sees('hqEditor', { worldId: 'lab' })).toBe(false);
  });

  it('follows the universe: Editor without the tick loses it', async () => {
    roles.editor = role('editor', EDITOR_DEFAULT_PERMISSIONS & ~SEE, 2);
    expect(await everywhere('editor')).toEqual([false, false, false]);
  });

  it('reads the tags of a world member who has no universe membership', async () => {
    tagged = [{ userId: 'old', worldId: 'hq', tags: ['admin'] }];
    expect(await sees('old', { worldId: 'hq' })).toBe(true);
    expect(await sees('old', { worldId: 'lab' })).toBe(false);
  });

  it('gives Everyone the permission only where they may see the place', async () => {
    roles.everyone = role('everyone', EVERYONE_DEFAULT_PERMISSIONS | SEE, 0);
    expect(await everywhere('stranger')).toEqual([true, true, true]);
    universe.isPublic = false;
    expect(await everywhere('stranger')).toEqual([false, false, false]);
    expect(await everywhere('plain')).toEqual([true, true, true]);
  });

  it('never names visits to a private room or world to somebody who may not see it', async () => {
    roles.everyone = role('everyone', EVERYONE_DEFAULT_PERMISSIONS | SEE, 0);
    rooms.push({ id: 'board', worldId: 'hq', isPublic: false });
    // A list for the universe or the world would include the private room, so a stranger gets neither
    expect(await sees('stranger', { universeId: 'u1' })).toBe(false);
    expect(await sees('stranger', { worldId: 'hq' })).toBe(false);
    expect(await sees('stranger', { roomId: 'board' })).toBe(false);
    expect(await sees('stranger', { worldId: 'lab' })).toBe(true);
    expect(await sees('stranger', { roomId: 'room-hq' })).toBe(true);
    // Members of the world, and the universe's Admins and Editors, see the private room, so their lists stay whole
    for (const id of ['plain', 'admin', 'editor', 'owner']) expect(await sees(id, { universeId: 'u1' })).toBe(true);

    rooms.pop();
    privateWorlds = ['lab'];
    expect(await sees('stranger', { universeId: 'u1' })).toBe(false);
    expect(await sees('stranger', { worldId: 'hq' })).toBe(true);
  });

  it('refuses a missing place', async () => {
    expect(await sees('owner', { universeId: 'nope' })).toBe(false);
    expect(await sees('owner', { worldId: 'nope' })).toBe(false);
    expect(await sees('owner', { roomId: 'nope' })).toBe(false);
  });

  it('decides the detail: manager with it, minimal without, full for a super admin', async () => {
    const viewer = (id: string, isSuperAdmin = false) => ({ kind: 'user', user: { id, isSuperAdmin } }) as unknown as Viewer;
    expect(await accessDetailFor(viewer('greeter'), { roomId: 'room-hq' })).toBe('manager');
    expect(await accessDetailFor(viewer('plain'), { roomId: 'room-hq' })).toBe('minimal');
    expect(await accessDetailFor(viewer('plain', true), { roomId: 'room-hq' })).toBe('full');
  });
});

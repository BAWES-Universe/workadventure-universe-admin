/**
 * A world's member list: only people who can see the world get it, and only the people who manage the world (and
 * super admins) see members' emails.
 */
import { NextRequest } from 'next/server';

jest.mock('@/lib/db', () => ({
  prisma: {
    world: { findUnique: jest.fn() },
    worldMember: { findUnique: jest.fn(), findMany: jest.fn() },
    ban: { findMany: async () => [] },
    roomAccess: { findMany: jest.fn().mockResolvedValue([]) },
    role: { findMany: jest.fn().mockResolvedValue([]) },
  },
}));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/woka-avatar', () => ({ withWokas: jest.fn((records) => Promise.resolve(records)) }));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { GET as getMembers } from '@/app/api/admin/worlds/[id]/members/route';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;

jest.mock('@/lib/roles', () => ({ BUILT_IN_ROLES: [{ key: 'admin', position: 1_000_000 }, { key: 'editor', position: 2 }, { key: 'member', position: 1 }, { key: 'everyone', position: 0 }] }));

const SESSIONS = {
  owner: { id: 'u-owner', uuid: 'uuid-owner', email: 'owner@example.test', name: 'Owner', tags: [], isSuperAdmin: false },
  admin: { id: 'u-admin', uuid: 'uuid-admin', email: 'a@example.test', name: 'Admin', tags: [], isSuperAdmin: false },
  member: { id: 'u-member', uuid: 'uuid-member', email: 'm@example.test', name: 'Member', tags: [], isSuperAdmin: false },
  stranger: { id: 'u-stranger', uuid: 'uuid-stranger', email: 's@example.test', name: 'Stranger', tags: [], isSuperAdmin: false },
  root: { id: 'u-root', uuid: 'uuid-root', email: 'root@example.test', name: 'Root', tags: [], isSuperAdmin: true },
};
type Who = keyof typeof SESSIONS;

const MEMBERS = [
  { id: 'm-1', userId: 'u-member', worldId: 'w', tags: ['member'], user: { id: 'u-member', name: 'Member', email: 'm@example.test' } },
  { id: 'm-2', userId: 'u-admin', worldId: 'w', tags: ['admin'], user: { id: 'u-admin', name: 'Admin', email: 'a@example.test' } },
];

function setUp(isPublic: boolean) {
  db.world.findUnique.mockImplementation(({ where, include }) => {
    if (where.id !== 'w') return Promise.resolve(null);
    const world = { id: 'w', isPublic, universeId: 'u', universe: { name: 'Butterfly Universe', isPublic: true, ownerId: 'u-owner' } };
    // canManageWorldMembers asks for the caller's admin membership
    if (include?.members) {
      const userId = include.members.where.userId;
      return Promise.resolve({ ...world, members: userId === 'u-admin' ? [MEMBERS[1]] : [] });
    }
    return Promise.resolve(world);
  });
  db.worldMember.findUnique.mockImplementation(({ where }) =>
    Promise.resolve(MEMBERS.find((m) => m.userId === where.userId_worldId.userId) ?? null),
  );
  db.worldMember.findMany.mockResolvedValue(MEMBERS);
}

async function membersAs(who: Who) {
  (getSessionUser as jest.Mock).mockResolvedValue(SESSIONS[who]);
  const response = await getMembers(new NextRequest('http://localhost/api/admin/worlds/w/members'), {
    params: Promise.resolve({ id: 'w' }),
  });
  return { status: response.status, body: await response.json() };
}

const emails = (body: { members: Array<{ user: { email: string | null } }> }) => body.members.map((m) => m.user.email);

describe('GET /api/admin/worlds/[id]/members', () => {
  beforeEach(() => jest.clearAllMocks());

  it('hides a private world from strangers', async () => {
    setUp(false);
    expect((await membersAs('stranger')).status).toBe(404);
  });

  it('shows a private world to its members, without emails', async () => {
    setUp(false);
    const { status, body } = await membersAs('member');
    expect(status).toBe(200);
    expect(emails(body)).toEqual([null, null]);
  });

  it('shows a public world to strangers, without emails', async () => {
    setUp(true);
    const { status, body } = await membersAs('stranger');
    expect(status).toBe(200);
    expect(body.canManage).toBe(false);
    expect(emails(body)).toEqual([null, null]);
  });

  it.each<Who>(['owner', 'admin', 'root'])('shows emails to %s', async (who) => {
    setUp(false);
    const { status, body } = await membersAs(who);
    expect(status).toBe(200);
    expect(emails(body)).toEqual(['m@example.test', 'a@example.test']);
  });

  it('gives the total and your own roles, and with ?limit the first members by rank only', async () => {
    setUp(true);
    (getSessionUser as jest.Mock).mockResolvedValue(SESSIONS.admin);
    const response = await getMembers(new NextRequest('http://localhost/api/admin/worlds/w/members?limit=1'), {
      params: Promise.resolve({ id: 'w' }),
    });
    const body = await response.json();
    expect(body.total).toBe(2);
    expect(body.yourTags).toEqual(['admin']);
    // Who is asking and which universe it is, so a member card can say "You own …" and "Owns …".
    expect(body.yourId).toBe(SESSIONS.admin.id);
    expect(body.universeName).toBe('Butterfly Universe');
    // The preview asked for the admin (first by rank) only, and skipped the visit history.
    const preview = db.worldMember.findMany.mock.calls.at(-1)?.[0];
    expect(preview.where.id).toEqual({ in: ['m-2'] });
    expect(db.roomAccess.findMany).not.toHaveBeenCalled();
  });

  it('ranks the preview by where the universe ranks each role, so a custom role beats Member and Editor', async () => {
    setUp(true);
    const people = [
      { id: 'm-1', userId: 'u-member', worldId: 'w', tags: ['member'], user: { id: 'u-member', name: 'Member', email: null } },
      { id: 'm-3', userId: 'u-lina', worldId: 'w', tags: ['member', 'accountant'], user: { id: 'u-lina', name: 'Lina', email: null } },
      { id: 'm-4', userId: 'u-omar', worldId: 'w', tags: ['member', 'editor'], user: { id: 'u-omar', name: 'Omar', email: null } },
    ];
    db.worldMember.findMany.mockResolvedValue(people);
    db.role.findMany.mockResolvedValueOnce([{ key: 'accountant', position: 12 }]);
    (getSessionUser as jest.Mock).mockResolvedValue(SESSIONS.member);
    await getMembers(new NextRequest('http://localhost/api/admin/worlds/w/members?limit=2'), { params: Promise.resolve({ id: 'w' }) });
    expect(db.role.findMany).toHaveBeenCalledWith({ where: { universeId: 'u' }, select: { key: true, position: true } });
    const preview = db.worldMember.findMany.mock.calls.at(-1)?.[0];
    expect(preview.where.id).toEqual({ in: ['m-3', 'm-4'] });
  });
});

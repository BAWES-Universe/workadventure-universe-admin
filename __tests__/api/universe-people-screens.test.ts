/**
 * What the Members screens read (#314): the members list filters by world, a member's page carries their last visit,
 * the invite sheet's people exclude members, and pending invitations can be listed and taken back.
 */
import { NextRequest } from 'next/server';
import { computeAccess } from '@/lib/role-access';
import { flag, combine } from '@/lib/permissions';

jest.mock('@/lib/db', () => ({
  prisma: {
    universeMember: { count: jest.fn(), findMany: jest.fn(), findUnique: jest.fn() },
    user: { findUnique: jest.fn(), findMany: jest.fn() },
    universe: { findUnique: jest.fn() },
    role: { findMany: jest.fn(), findFirst: jest.fn() },
    roomAccess: { aggregate: jest.fn(), findMany: jest.fn(), groupBy: jest.fn() },
    room: { findMany: jest.fn() },
    worldMember: { findMany: jest.fn() },
    membershipInvitation: { findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn(), count: jest.fn() },
    ownershipOffer: { findUnique: jest.fn() },
  },
}));
jest.mock('@/lib/woka-avatar', () => ({ withWokas: jest.fn(async (records: unknown[]) => records) }));
jest.mock('@/lib/friends', () => ({
  ...jest.requireActual('@/lib/friends'),
  listFriends: jest.fn(),
  searchPeople: jest.fn(),
}));
jest.mock('@/lib/universe-route', () => ({ ...jest.requireActual('@/lib/universe-route'), universeContext: jest.fn() }));

import { prisma } from '@/lib/db';
import { listFriends, searchPeople } from '@/lib/friends';
import { universeContext } from '@/lib/universe-route';
import { GET as listMembers } from '@/app/api/admin/universes/[id]/members/route';
import { GET as getMember } from '@/app/api/admin/universes/[id]/members/[userId]/route';
import { GET as candidates } from '@/app/api/admin/universes/[id]/invite-candidates/route';
import { GET as listInvitations } from '@/app/api/admin/universes/[id]/invitations/route';
import { DELETE as cancelInvitation } from '@/app/api/admin/universes/[id]/invitations/[invitationId]/route';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;
const context = universeContext as jest.Mock;
const friends = listFriends as jest.Mock;
const search = searchPeople as jest.Mock;

const UNIVERSE = { id: 'u1', name: 'BAWES', ownerId: 'owner' };
const WORLDS = ['hq', 'campus'];
const ZERO = BigInt(0);

function asViewer(kind: 'owner' | 'inviter' | 'hq-inviter' | 'plain') {
  const inviter = combine(flag('INVITE_AND_REMOVE'));
  const access = computeAccess({
    universeId: 'u1',
    worldIds: WORLDS,
    full: kind === 'owner',
    isOwner: kind === 'owner',
    everyone: ZERO,
    member: ZERO,
    membership: kind === 'owner' ? null : { allWorlds: true, worldIds: [] },
    roles:
      kind === 'inviter'
        ? [{ key: 'helper', position: 11, permissions: inviter, allWorlds: true, worldIds: [] }]
        : kind === 'hq-inviter'
          ? [{ key: 'helper', position: 11, permissions: inviter, allWorlds: false, worldIds: ['hq'] }]
          : [],
  });
  const user = { id: kind === 'owner' ? 'owner' : 'me', uuid: `uuid-${kind}`, email: `${kind}@example.test`, name: kind, tags: [], isSuperAdmin: false };
  context.mockResolvedValue({ ok: true, user, access, universe: UNIVERSE });
}

const request = (path: string, init?: ConstructorParameters<typeof NextRequest>[1]) => new NextRequest(`http://localhost${path}`, init);
const params = <Extra extends Record<string, string> = Record<never, string>>(extra?: Extra) => ({ params: Promise.resolve({ id: 'u1', ...extra } as { id: string } & Extra) });

beforeEach(() => {
  jest.clearAllMocks();
  db.universeMember.count.mockResolvedValue(0);
  db.universeMember.findMany.mockResolvedValue([]);
  db.universeMember.findUnique.mockResolvedValue(null);
  db.user.findUnique.mockResolvedValue({ id: 'owner', name: 'Khalid', email: 'khalid@example.test' });
  db.user.findMany.mockResolvedValue([]);
  db.universe.findUnique.mockResolvedValue({ createdAt: new Date('2026-10-01T00:00:00Z') });
  db.role.findMany.mockResolvedValue([]);
  db.roomAccess.aggregate.mockResolvedValue({ _max: { accessedAt: null } });
  db.roomAccess.findMany.mockResolvedValue([]);
  db.roomAccess.groupBy.mockResolvedValue([]);
  db.membershipInvitation.findMany.mockResolvedValue([]);
  db.membershipInvitation.count.mockResolvedValue(0);
  db.ownershipOffer.findUnique.mockResolvedValue(null);
  friends.mockResolvedValue({ friends: [], incoming: [], outgoing: [], blocked: [] });
  search.mockResolvedValue([]);
});

describe('GET members?worldId=', () => {
  it('keeps people whose membership or a role reaches that world', async () => {
    asViewer('owner');
    const response = await listMembers(request('/api/admin/universes/u1/members?worldId=hq'), params());
    expect(response.status).toBe(200);
    const where = db.universeMember.findMany.mock.calls[0][0].where;
    expect(where.OR).toEqual([
      { allWorlds: true },
      { worldIds: { has: 'hq' } },
      { roles: { some: { OR: [{ allWorlds: true }, { worldIds: { has: 'hq' } }] } } },
    ]);
  });

  it('leaves out who already has a role, for the Give sheet', async () => {
    asViewer('owner');
    db.role.findFirst.mockResolvedValue({ id: 'r-mod', key: 'moderator', showBadge: true });
    await listMembers(request('/api/admin/universes/u1/members?withoutRoleId=r-mod'), params());
    expect(db.role.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'r-mod', universeId: 'u1' } }));
    expect(db.universeMember.findMany.mock.calls[0][0].where.AND).toEqual([{ roles: { none: { roleId: 'r-mod' } } }]);
  });

  it('ignores withoutRoleId for a hidden role the viewer may not see the holders of, and for Member', async () => {
    asViewer('plain');
    db.role.findFirst.mockResolvedValue({ id: 'r-secret', key: 'secret', showBadge: false });
    await listMembers(request('/api/admin/universes/u1/members?withoutRoleId=r-secret'), params());
    expect(db.universeMember.findMany.mock.calls[0][0].where.AND).toBeUndefined();
    asViewer('owner');
    db.role.findFirst.mockResolvedValue({ id: 'r-member', key: 'member', showBadge: true });
    await listMembers(request('/api/admin/universes/u1/members?withoutRoleId=r-member'), params());
    expect(db.universeMember.findMany.mock.calls[1][0].where.AND).toBeUndefined();
  });

  it('sends the owner with their face and whether they joined, so the screens can list them first', async () => {
    asViewer('owner');
    const body = await (await listMembers(request('/api/admin/universes/u1/members'), params())).json();
    expect(body.owner).toMatchObject({ userId: 'owner', name: 'Khalid', email: 'khalid@example.test', joined: false });
  });

  it('keeps the owner’s email from people who do not manage members', async () => {
    asViewer('plain');
    const body = await (await listMembers(request('/api/admin/universes/u1/members'), params())).json();
    expect(body.owner.email).toBeNull();
  });
});

describe('GET members/[userId]', () => {
  const row = (userId: string) => ({
    id: `m-${userId}`,
    userId,
    universeId: 'u1',
    allWorlds: true,
    worldIds: [],
    joinedAt: new Date('2026-10-02T00:00:00Z'),
    user: { id: userId, name: 'Sara', email: 'sara@example.test' },
    roles: [],
  });

  it('adds when they last came into any room of the universe, from the room visits', async () => {
    asViewer('owner');
    db.universeMember.findUnique.mockResolvedValue(row('sara'));
    db.roomAccess.aggregate.mockResolvedValue({ _max: { accessedAt: new Date('2026-10-16T10:00:00Z') } });
    const body = await (await getMember(request('/api/admin/universes/u1/members/sara'), params({ userId: 'sara' }))).json();
    expect(db.roomAccess.aggregate).toHaveBeenCalledWith({ where: { universeId: 'u1', userId: 'sara' }, _max: { accessedAt: true } });
    expect(body.member.lastVisitedAt).toBe('2026-10-16T10:00:00.000Z');
  });

  it('says null when they never came', async () => {
    asViewer('owner');
    db.universeMember.findUnique.mockResolvedValue(row('sara'));
    const body = await (await getMember(request('/api/admin/universes/u1/members/sara'), params({ userId: 'sara' }))).json();
    expect(body.member.lastVisitedAt).toBeNull();
  });

  it('opens the owner’s page even though they never joined, with nothing to give and nothing to remove', async () => {
    asViewer('owner');
    const body = await (await getMember(request('/api/admin/universes/u1/members/owner'), params({ userId: 'owner' }))).json();
    expect(body.member).toMatchObject({ userId: 'owner', isOwner: true, roles: [] });
    expect(body.can).toMatchObject({ giveRoleIds: [], remove: false });
  });

  describe('passing the universe on (#820)', () => {
    const asSuperAdmin = () => {
      context.mockResolvedValue({
        ok: true,
        user: { id: 'root', uuid: 'uuid-root', email: 'root@example.test', name: 'Root', tags: [], isSuperAdmin: true },
        access: computeAccess({ universeId: 'u1', worldIds: WORLDS, full: false, isOwner: false, everyone: ZERO, member: ZERO, membership: null, roles: [] }),
        universe: UNIVERSE,
      });
    };

    it('lets the owner offer to a member who is not the owner', async () => {
      asViewer('owner');
      db.universeMember.findUnique.mockResolvedValue(row('sara'));
      const body = await (await getMember(request('/api/admin/universes/u1/members/sara'), params({ userId: 'sara' }))).json();
      expect(body.ownership).toMatchObject({ canOffer: true, onBehalfOf: null, waiting: null });
    });

    it('lets a super admin offer too, and says whose universe it is', async () => {
      asSuperAdmin();
      db.universeMember.findUnique.mockResolvedValue(row('sara'));
      db.user.findUnique.mockResolvedValue({ name: 'Khalid' });
      const body = await (await getMember(request('/api/admin/universes/u1/members/sara'), params({ userId: 'sara' }))).json();
      expect(body.ownership).toMatchObject({ canOffer: true, onBehalfOf: 'Khalid' });
    });

    it('says “The owner” when the owner has no name, never an email', async () => {
      asSuperAdmin();
      db.universeMember.findUnique.mockResolvedValue(row('sara'));
      db.user.findUnique.mockResolvedValue({ name: '   ', email: 'khalid@example.test' });
      const body = await (await getMember(request('/api/admin/universes/u1/members/sara'), params({ userId: 'sara' }))).json();
      expect(body.ownership.onBehalfOf).toBe('The owner');
      expect(JSON.stringify(body.ownership)).not.toMatch(/@/);
    });

    it('offers nothing to anyone else, to the owner themselves, or to someone who is not a member', async () => {
      asViewer('inviter');
      db.universeMember.findUnique.mockResolvedValue(row('sara'));
      let body = await (await getMember(request('/api/admin/universes/u1/members/sara'), params({ userId: 'sara' }))).json();
      expect(body.ownership).toMatchObject({ canOffer: false, waiting: null });

      asViewer('owner');
      body = await (await getMember(request('/api/admin/universes/u1/members/owner'), params({ userId: 'owner' }))).json();
      expect(body.ownership.canOffer).toBe(false);
    });

    it('shows the waiting offer to the owner only, on the page of the person it is for, and no second offer while it waits', async () => {
      db.ownershipOffer.findUnique.mockResolvedValue({ toUserId: 'sara', createdAt: new Date('2026-11-05T09:00:00Z'), toUser: { name: 'Sara' } });
      db.universeMember.findUnique.mockResolvedValue(row('sara'));
      asViewer('owner');
      let body = await (await getMember(request('/api/admin/universes/u1/members/sara'), params({ userId: 'sara' }))).json();
      expect(body.ownership).toMatchObject({ canOffer: false, waiting: { toUserId: 'sara', toName: 'Sara', toThem: true } });

      db.universeMember.findUnique.mockResolvedValue(row('omar'));
      body = await (await getMember(request('/api/admin/universes/u1/members/omar'), params({ userId: 'omar' }))).json();
      expect(body.ownership).toMatchObject({ canOffer: false, waiting: { toUserId: 'sara', toThem: false } });

      asViewer('inviter');
      db.universeMember.findUnique.mockResolvedValue(row('sara'));
      body = await (await getMember(request('/api/admin/universes/u1/members/sara'), params({ userId: 'sara' }))).json();
      expect(body.ownership.waiting).toBeNull();
      expect(db.ownershipOffer.findUnique).toHaveBeenCalledTimes(2);
    });

    it('says when the owner got the universe and from whom, by name', async () => {
      asViewer('owner');
      db.universe.findUnique.mockResolvedValue({ createdAt: new Date('2026-10-01T00:00:00Z'), ownerSince: new Date('2026-11-05T09:00:00Z'), previousOwner: { name: 'Yousef' } });
      const body = await (await getMember(request('/api/admin/universes/u1/members/owner'), params({ userId: 'owner' }))).json();
      expect(body.ownership).toMatchObject({ since: '2026-11-05T09:00:00.000Z', from: 'Yousef' });
    });
  });

  it('is a 404 for someone who is neither a member nor the owner', async () => {
    asViewer('owner');
    const response = await getMember(request('/api/admin/universes/u1/members/nobody'), params({ userId: 'nobody' }));
    expect(response.status).toBe(404);
  });
});

describe('GET invite-candidates', () => {
  const visit = (userId: string, name: string, at: string, room = 'Lobby', world = 'HQ') => ({
    userId,
    accessedAt: new Date(at),
    room: { id: `room-${room}`, name: room },
    world: { id: `w-${world}`, name: world },
    user: { name },
  });

  it('needs the permission to invite', async () => {
    asViewer('plain');
    const response = await candidates(request('/api/admin/universes/u1/invite-candidates'), params());
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe('Needs Invite and remove people');
  });

  it('lists this week’s visitors once each, then friends who did not visit, and leaves out members and pending invitations', async () => {
    asViewer('inviter');
    // Each person's newest visit first, then those visits
    db.roomAccess.groupBy.mockResolvedValueOnce([
      { userId: 'hanan', _max: { accessedAt: new Date('2026-10-16T10:00:00Z') } },
      { userId: 'sara', _max: { accessedAt: new Date('2026-10-16T09:00:00Z') } },
      { userId: 'jana', _max: { accessedAt: new Date('2026-10-16T08:00:00Z') } },
      { userId: 'reem', _max: { accessedAt: new Date('2026-10-14T08:00:00Z') } },
    ]);
    db.roomAccess.findMany.mockResolvedValue([
      visit('hanan', 'Hanan', '2026-10-16T10:00:00Z'),
      visit('hanan', 'Hanan', '2026-10-15T10:00:00Z'),
      visit('sara', 'Sara', '2026-10-16T09:00:00Z'),
      visit('jana', 'Jana', '2026-10-16T08:00:00Z'),
      visit('reem', 'Reem', '2026-10-14T08:00:00Z'),
    ]);
    friends.mockResolvedValue({ friends: [{ uuid: 'uuid-hanan' }, { uuid: 'uuid-tariq' }, { uuid: 'uuid-sara' }], incoming: [], outgoing: [], blocked: [] });
    db.user.findMany.mockResolvedValue([
      { id: 'hanan', uuid: 'uuid-hanan', name: 'Hanan' },
      { id: 'tariq', uuid: 'uuid-tariq', name: 'Tariq' },
      { id: 'sara', uuid: 'uuid-sara', name: 'Sara' },
    ]);
    db.universeMember.findMany.mockResolvedValue([{ userId: 'sara' }]);
    db.membershipInvitation.findMany.mockResolvedValue([{ invitedUserId: 'jana' }]);
    // No room anyone was in is open to chosen roles only
    db.room.findMany.mockResolvedValue([]);

    const body = await (await candidates(request('/api/admin/universes/u1/invite-candidates'), params())).json();
    expect(body.visitors.map((person: { userId: string }) => person.userId)).toEqual(['hanan', 'reem']);
    expect(body.visitors[0]).toMatchObject({ friend: true, room: { name: 'Lobby' }, world: { name: 'HQ' } });
    expect(body.visitors[1].friend).toBe(false);
    expect(body.friends.map((person: { userId: string }) => person.userId)).toEqual(['tariq']);
    expect(body.friends[0].lastVisitedAt).toBeNull();
    // This week only, one row per person, newest first, and never the owner, you, members or people invited already
    const grouped = db.roomAccess.groupBy.mock.calls[0][0];
    expect(grouped).toMatchObject({ by: ['userId'], orderBy: { _max: { accessedAt: 'desc' } }, take: 20 });
    expect(grouped.where.universeId).toBe('u1');
    expect(grouped.where.userId.notIn).toEqual(['me', 'owner']);
    expect(grouped.where.accessedAt.gte).toBeInstanceOf(Date);
    expect(grouped.where.user.AND).toEqual(
      expect.arrayContaining([
        { universeMemberships: { none: { universeId: 'u1' } } },
        { membershipInvitationsReceived: { none: { status: 'pending', OR: [{ universeId: 'u1' }, { world: { universeId: 'u1' } }] } } },
      ]),
    );
    expect(db.roomAccess.findMany.mock.calls[0][0].where.OR).toEqual([
      { userId: 'hanan', accessedAt: new Date('2026-10-16T10:00:00Z') },
      { userId: 'sara', accessedAt: new Date('2026-10-16T09:00:00Z') },
      { userId: 'jana', accessedAt: new Date('2026-10-16T08:00:00Z') },
      { userId: 'reem', accessedAt: new Date('2026-10-14T08:00:00Z') },
    ]);
  });

  it('says nothing of where a visitor was when that room keeps the person inviting out', async () => {
    asViewer('inviter');
    db.roomAccess.groupBy.mockResolvedValueOnce([{ userId: 'hanan', _max: { accessedAt: new Date('2026-10-16T10:00:00Z') } }]);
    db.roomAccess.findMany.mockResolvedValue([visit('hanan', 'Hanan', '2026-10-16T10:00:00Z', 'Board')]);
    friends.mockResolvedValue({ friends: [], incoming: [], outgoing: [], blocked: [] });
    db.user.findMany.mockResolvedValue([]);
    db.universeMember.findMany.mockResolvedValue([]);
    db.membershipInvitation.findMany.mockResolvedValue([]);
    db.worldMember.findMany.mockResolvedValue([]);
    db.room.findMany.mockResolvedValue([{ id: 'room-Board', isPublic: false, enterRoleIds: ['r-accountant'], world: { id: 'w-HQ', universe: { ownerId: 'someone-else' } } }]);

    const body = await (await candidates(request('/api/admin/universes/u1/invite-candidates'), params())).json();
    expect(body.visitors[0]).toMatchObject({ userId: 'hanan', room: null, world: null });
  });

  it('searches by name with the friends search once two letters are typed, never listing members', async () => {
    asViewer('inviter');
    search.mockResolvedValue([{ uuid: 'uuid-lina', name: 'Lina' }, { uuid: 'uuid-sara', name: 'Sara' }]);
    db.user.findMany.mockResolvedValue([
      { id: 'lina', uuid: 'uuid-lina', name: 'Lina' },
      { id: 'sara', uuid: 'uuid-sara', name: 'Sara' },
    ]);
    db.universeMember.findMany.mockResolvedValue([{ userId: 'sara' }]);
    const body = await (await candidates(request('/api/admin/universes/u1/invite-candidates?q=li'), params())).json();
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ id: 'me' }), 'li');
    expect(body.results.map((person: { userId: string }) => person.userId)).toEqual(['lina']);
  });

  it('does not search for one letter', async () => {
    asViewer('inviter');
    await candidates(request('/api/admin/universes/u1/invite-candidates?q=l'), params());
    expect(search).not.toHaveBeenCalled();
  });
});

describe('invitations list and cancel', () => {
  const pending = {
    id: 'inv1',
    status: 'pending',
    universeId: 'u1',
    allWorlds: false,
    worldIds: ['campus'],
    worldId: 'campus',
    roleIds: [],
    tags: [],
    invitedAt: new Date('2026-10-17T10:00:00Z'),
    invitedUser: { id: 'jana', name: 'Jana', email: 'jana@example.test' },
    invitedBy: { id: 'sara', name: 'Sara' },
  };

  it('lists pending invitations for people who may invite, and nothing for others', async () => {
    asViewer('inviter');
    db.membershipInvitation.findMany.mockResolvedValue([pending]);
    const body = await (await listInvitations(request('/api/admin/universes/u1/invitations'), params())).json();
    expect(body.canCancel).toBe(true);
    expect(body.invitations[0]).toMatchObject({ id: 'inv1', userId: 'jana', worlds: { allWorlds: false, worldIds: ['campus'] }, invitedBy: { name: 'Sara' } });

    asViewer('plain');
    const none = await (await listInvitations(request('/api/admin/universes/u1/invitations'), params())).json();
    expect(none).toEqual({ invitations: [], canCancel: false, total: 0, nextCursor: null });
  });

  it('lists every pending invitation to whoever may invite in some world, and marks the ones they may take back', async () => {
    const campusOnly = { ...pending, id: 'inv-campus' };
    const hqOnly = { ...pending, id: 'inv-hq', worldIds: ['hq'], worldId: 'hq' };
    const everyWorld = { ...pending, id: 'inv-all', allWorlds: true, worldIds: [] };
    const older = { ...pending, id: 'inv-old', universeId: null, allWorlds: false, worldIds: [], worldId: 'campus' };
    db.membershipInvitation.findMany.mockResolvedValue([campusOnly, hqOnly, everyWorld, older]);

    // Invites in the HQ world only: sees all four, as every admin of the universe does, but may take back just HQ's
    asViewer('hq-inviter');
    const scoped = await (await listInvitations(request('/api/admin/universes/u1/invitations'), params())).json();
    expect(scoped.invitations.map((invitation: { id: string }) => invitation.id)).toEqual(['inv-campus', 'inv-hq', 'inv-all', 'inv-old']);
    expect(scoped.invitations.filter((invitation: { canCancel: boolean }) => invitation.canCancel).map((invitation: { id: string }) => invitation.id)).toEqual(['inv-hq']);
    expect(scoped.canCancel).toBe(true);
    // A second query asks for the ones that start in their worlds, so 200 newer elsewhere can't push them out
    expect(db.membershipInvitation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ allWorlds: false, worldId: { in: ['hq'] } }), take: 200 }),
    );

    asViewer('inviter');
    const everywhere = await (await listInvitations(request('/api/admin/universes/u1/invitations'), params())).json();
    expect(everywhere.invitations).toHaveLength(4);
    expect(everywhere.invitations.every((invitation: { canCancel: boolean }) => invitation.canCancel)).toBe(true);

    // Nothing they may take back is waiting: the list is there, with nothing to cancel
    asViewer('hq-inviter');
    db.membershipInvitation.findMany.mockResolvedValue([campusOnly, everyWorld]);
    const unreachable = await (await listInvitations(request('/api/admin/universes/u1/invitations'), params())).json();
    expect(unreachable.invitations).toHaveLength(2);
    expect(unreachable.canCancel).toBe(false);
  });

  it('keeps the invitations a world-limited inviter can take back in the list when 200 newer ones in two worlds fill the first query', async () => {
    // 200 newer invitations start in HQ but also name Campus: an HQ-only inviter may not take those back
    const wide = Array.from({ length: 200 }, (_, index) => ({
      ...pending,
      id: `wide-${index}`,
      worldIds: ['hq', 'campus'],
      worldId: 'hq',
      invitedAt: new Date(Date.UTC(2026, 10, 1, 12, 0, 200 - index)),
    }));
    const hqOnly = { ...pending, id: 'inv-hq-only', worldIds: ['hq'], worldId: 'hq', invitedAt: new Date('2026-10-01T09:00:00Z') };
    const store = [...wide, hqOnly];
    // A small stand-in for the database: the filters the route asks for, newest first, cut at take
    db.membershipInvitation.findMany.mockImplementation(async (args: { where: Record<string, unknown>; take: number }) => {
      const { allWorlds, worldId, NOT } = args.where as { allWorlds?: boolean; worldId?: { in: string[] }; NOT?: { worldIds?: { hasSome: string[] } } };
      return store
        .filter((row) => allWorlds === undefined || row.allWorlds === allWorlds)
        .filter((row) => !worldId || worldId.in.includes(row.worldId))
        .filter((row) => !NOT?.worldIds || !row.worldIds.some((id) => NOT.worldIds!.hasSome.includes(id)))
        .sort((a, b) => b.invitedAt.getTime() - a.invitedAt.getTime())
        .slice(0, args.take);
    });

    asViewer('hq-inviter');
    const body = await (await listInvitations(request('/api/admin/universes/u1/invitations'), params())).json();
    const mine = body.invitations.find((invitation: { id: string }) => invitation.id === 'inv-hq-only');
    expect(mine).toMatchObject({ id: 'inv-hq-only', canCancel: true });
    expect(body.canCancel).toBe(true);
  });

  it('lists 200 at a time, says how many wait in all, and hands out a place to ask for the next 200', async () => {
    const many = Array.from({ length: 201 }, (_, index) => ({ ...pending, id: `inv-${index}`, invitedAt: new Date(Date.UTC(2026, 9, 17, 10, 0, 0) - index * 1000) }));
    db.membershipInvitation.findMany.mockResolvedValue(many);
    db.membershipInvitation.count.mockResolvedValue(450);
    asViewer('owner');
    const first = await (await listInvitations(request('/api/admin/universes/u1/invitations'), params())).json();
    expect(first.invitations).toHaveLength(200);
    expect(first.total).toBe(450);
    expect(typeof first.nextCursor).toBe('string');
    // One more than shown is asked for, to know there is a next page; same-time invitations are told apart by id
    expect(db.membershipInvitation.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 201, orderBy: [{ invitedAt: 'desc' }, { id: 'desc' }] }));

    // The next page starts after the last one shown, and nothing more is added to it
    db.membershipInvitation.findMany.mockClear();
    db.membershipInvitation.findMany.mockResolvedValue(many.slice(0, 5));
    asViewer('hq-inviter');
    const next = await (await listInvitations(request(`/api/admin/universes/u1/invitations?cursor=${first.nextCursor}`), params())).json();
    expect(next.nextCursor).toBeNull();
    expect(db.membershipInvitation.findMany).toHaveBeenCalledTimes(1);
    const where = db.membershipInvitation.findMany.mock.calls[0][0].where;
    expect(where.AND[1]).toEqual({ OR: [{ invitedAt: { lt: many[199].invitedAt } }, { invitedAt: many[199].invitedAt, id: { lt: 'inv-199' } }] });
  });

  it('refuses a place in the list that makes no sense', async () => {
    asViewer('owner');
    const response = await listInvitations(request('/api/admin/universes/u1/invitations?cursor=nonsense'), params());
    expect(response.status).toBe(400);
    expect(db.membershipInvitation.findMany).not.toHaveBeenCalled();
  });

  it('keeps a role whose badge is hidden off the invitations of viewers who may not see it', async () => {
    const withRoles = { ...pending, roleIds: ['r-mod', 'r-secret'] };
    db.membershipInvitation.findMany.mockResolvedValue([withRoles]);
    db.role.findMany.mockResolvedValue([{ id: 'r-secret' }]);

    // May invite but not give roles: the hidden role is not named, the visible one is
    asViewer('inviter');
    const viewer = await (await listInvitations(request('/api/admin/universes/u1/invitations'), params())).json();
    expect(viewer.invitations[0].roleIds).toEqual(['r-mod']);
    expect(db.role.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { universeId: 'u1', showBadge: false, id: { in: ['r-mod', 'r-secret'] } } }));

    // The owner sees every role, so nothing is left out
    db.role.findMany.mockClear();
    asViewer('owner');
    const owner = await (await listInvitations(request('/api/admin/universes/u1/invitations'), params())).json();
    expect(owner.invitations[0].roleIds).toEqual(['r-mod', 'r-secret']);
    expect(db.role.findMany).not.toHaveBeenCalled();
  });

  it('takes back an invitation, as someone who may invite in the worlds it names', async () => {
    asViewer('inviter');
    db.membershipInvitation.findFirst.mockResolvedValue(pending);
    const response = await cancelInvitation(request('/api/admin/universes/u1/invitations/inv1', { method: 'DELETE' }), params({ invitationId: 'inv1' }));
    expect(response.status).toBe(200);
    expect(db.membershipInvitation.update).toHaveBeenCalledWith({ where: { id: 'inv1' }, data: expect.objectContaining({ status: 'cancelled' }) });
  });

  it('refuses without the permission, and an invitation already answered', async () => {
    asViewer('plain');
    db.membershipInvitation.findFirst.mockResolvedValue(pending);
    const refused = await cancelInvitation(request('/api/admin/universes/u1/invitations/inv1', { method: 'DELETE' }), params({ invitationId: 'inv1' }));
    expect(refused.status).toBe(403);
    expect(db.membershipInvitation.update).not.toHaveBeenCalled();

    asViewer('inviter');
    db.membershipInvitation.findFirst.mockResolvedValue({ ...pending, status: 'accepted' });
    const answered = await cancelInvitation(request('/api/admin/universes/u1/invitations/inv1', { method: 'DELETE' }), params({ invitationId: 'inv1' }));
    expect(answered.status).toBe(400);
  });
});

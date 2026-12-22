/**
 * GET /api/me/people/[uuid]/places: the "Owns · Member of" line and "Worlds in common" on the game's direct message
 * profile. A private place the asker cannot see is neither named nor counted.
 */
import { NextRequest } from 'next/server';

jest.mock('@/lib/db', () => ({
  prisma: {
    user: { findUnique: jest.fn() },
    worldMember: { findMany: jest.fn() },
    universe: { findMany: jest.fn() },
    $transaction: jest.fn((reads: Promise<unknown>[]) => Promise.all(reads)),
  },
}));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/system-user', () => ({
  hiddenSystemOwnerId: jest.fn().mockResolvedValue(null),
  notSystemUniverse: (ownerId: string | null) => (ownerId ? { ownerId: { not: ownerId } } : {}),
  notSystemWorld: () => ({}),
}));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { hiddenSystemOwnerId } from '@/lib/system-user';
import { GET } from '@/app/api/me/people/[uuid]/places/route';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>> & { $transaction: jest.Mock };
const session = getSessionUser as jest.Mock;

const world = (id: string, name: string, isPublic = true, ownerId = 'them') => ({
  world: { id, name, isPublic, universe: { name: 'Bawes', isPublic: true, ownerId } },
});

/** `mine` is what the asker is a member of; `theirs` what the person is. */
function memberships(mine: string[], theirs: ReturnType<typeof world>[]) {
  db.worldMember.findMany.mockImplementation(async ({ where }: { where: { userId: string } }) =>
    where.userId === 'me' ? mine.map((worldId) => ({ worldId })) : theirs,
  );
}

async function places(origin?: string) {
  const url = 'http://localhost:3333/api/me/people/abc/places';
  const res = await GET(new NextRequest(url, origin ? { headers: { Origin: origin } } : undefined), {
    params: Promise.resolve({ uuid: 'abc' }),
  });
  return { status: res.status, body: await res.json() };
}

describe('a person’s places', () => {
  beforeEach(() => {
    session.mockResolvedValue({ id: 'me', isSuperAdmin: false });
    db.user.findUnique.mockResolvedValue({ id: 'them' });
    db.universe.findMany.mockResolvedValue([]);
    memberships([], []);
  });

  it('asks for a sign-in', async () => {
    session.mockResolvedValue(null);
    expect((await places()).status).toBe(401);
  });

  it('refuses a site that is not the game', async () => {
    expect((await places('https://elsewhere.example')).status).toBe(403);
  });

  it('says when there is no such person', async () => {
    db.user.findUnique.mockResolvedValue(null);
    expect((await places()).status).toBe(404);
  });

  it('names the worlds you are both members of, with their universe', async () => {
    memberships(['w1'], [world('w1', 'Office'), world('w2', 'Garden')]);
    expect((await places()).body).toEqual({
      universes: 0,
      worlds: 2,
      shared: [{ id: 'w1', name: 'Office', universe: 'Bawes' }],
    });
  });

  it('leaves a private world you cannot see out of the count', async () => {
    memberships(['w1'], [world('w1', 'Office', false), world('w2', 'Secret', false)]);
    const { body } = await places();
    expect(body.worlds).toBe(1);
    expect(JSON.stringify(body)).not.toContain('Secret');
  });

  it('counts the universes you can see', async () => {
    memberships(['w9'], []);
    db.universe.findMany.mockResolvedValue([
      { isPublic: true, ownerId: 'them', worlds: [] },
      { isPublic: false, ownerId: 'them', worlds: [{ id: 'w9' }] },
      { isPublic: false, ownerId: 'them', worlds: [{ id: 'hidden' }] },
    ]);
    expect((await places()).body.universes).toBe(2);
  });

  it('keeps the count to this person’s universes while System’s are hidden', async () => {
    (hiddenSystemOwnerId as jest.Mock).mockResolvedValueOnce('system');
    await places();
    expect(db.universe.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { AND: [{ ownerId: 'them' }, { ownerId: { not: 'system' } }] } }),
    );
  });

  it('reads both people’s memberships from one snapshot', async () => {
    await places();
    expect(db.$transaction).toHaveBeenLastCalledWith(expect.any(Array), { isolationLevel: 'RepeatableRead' });
  });

  it('looks the person up by the id as given, percent signs and all', async () => {
    await GET(new NextRequest('http://localhost:3333/api/me/people/x/places'), {
      params: Promise.resolve({ uuid: 'person%41' }),
    });
    expect(db.user.findUnique).toHaveBeenLastCalledWith(expect.objectContaining({ where: { uuid: 'person%41' } }));
  });
});

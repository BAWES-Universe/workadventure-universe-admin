/**
 * The game is told a place is members only only while nobody else may walk in, against a real database. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
/** @jest-environment node */
let who = '';
jest.mock('@/lib/oidc', () => ({
  ...jest.requireActual('@/lib/oidc'),
  authenticateRequest: async () => ({ isAuthenticated: true, identifier: who, email: `${who}@example.test`, name: 'Sara' }),
  validateAccessToken: async () => ({ sub: who }),
}));
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/room/access/route';
import { prisma } from '@/lib/db';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);

run("the tags of a person's own place", () => {
  const token = process.env.ADMIN_API_TOKEN;
  let userId = '';
  let universeId = '';
  let worldId = '';
  let roomId = '';
  const uri = `http://play.test/@/place-${tag}/main/my-place`;

  beforeAll(async () => {
    process.env.ADMIN_API_TOKEN = 'place-test';
    who = `place-owner-${tag}`;
    userId = (await prisma.user.create({ data: { uuid: who, email: `${who}@example.test`, name: 'Sara' } })).id;
    universeId = (await prisma.universe.create({ data: { slug: `place-${tag}`, name: 'Sara', ownerId: userId, isPublic: false } })).id;
    worldId = (await prisma.world.create({ data: { universeId, slug: 'main', name: 'Main', isPublic: false } })).id;
    roomId = (await prisma.room.create({ data: { worldId, slug: 'my-place', name: "Sara's place", isPublic: false, isPlace: true } })).id;
  });

  afterAll(async () => {
    process.env.ADMIN_API_TOKEN = token;
    await prisma.universe.deleteMany({ where: { id: universeId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  });

  const visit = async (isPublic: boolean): Promise<string[]> => {
    await prisma.universe.update({ where: { id: universeId }, data: { isPublic } });
    await prisma.world.update({ where: { id: worldId }, data: { isPublic } });
    await prisma.room.update({ where: { id: roomId }, data: { isPublic } });
    const query = new URLSearchParams({ userIdentifier: who, playUri: uri, accessToken: 't' });
    const response = await GET(new NextRequest(`http://orbit.test/api/room/access?${query}`, { headers: { authorization: 'Bearer place-test' } }));
    return (await response.json()).tags;
  };

  it('says members only, then not once opened to everyone, then again once closed', async () => {
    const closed = await visit(false);
    expect(closed).toEqual(expect.arrayContaining(['place-owner', 'place-members-only']));
    const open = await visit(true);
    expect(open).toContain('place-owner');
    expect(open).not.toContain('place-members-only');
    expect(await visit(false)).toContain('place-members-only');
  }, 30000);
});

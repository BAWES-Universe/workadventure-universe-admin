/**
 * @jest-environment node
 *
 * POST /api/templates/gallery/try: who gets the address of a walk-through, and for which world.
 */
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/templates/gallery/try/route';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdminsAddress, parseTryRoom, tryTag } from '@/lib/try-map';

jest.mock('@/lib/db', () => ({
  prisma: { roomTemplateMap: { findFirst: jest.fn() }, world: { findFirst: jest.fn(), findUnique: jest.fn() }, roomAccess: { findFirst: jest.fn() } },
}));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;
const signedIn = getSessionUser as jest.Mock;
const WORLD = { id: 'w', slug: 'h q', universe: { slug: 'bawes', ownerId: 'u-1' } };

const ask = async (body: unknown) => {
  const response = await POST(new NextRequest('http://localhost/api/templates/gallery/try', { method: 'POST', body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() };
};

const key = process.env.ENCRYPTION_KEY;
afterAll(() => {
  process.env.ENCRYPTION_KEY = key;
});

beforeEach(() => {
  process.env.ENCRYPTION_KEY = 'a'.repeat(64);
  jest.clearAllMocks();
  signedIn.mockResolvedValue({ id: 'u-1', isSuperAdmin: false });
  db.roomTemplateMap.findFirst.mockResolvedValue({ id: 'map-1', name: 'Tea Garden', mapUrl: 'https://x/tea.tmj' });
  db.world.findFirst.mockResolvedValue(WORLD);
});

it('gives an address in the chosen world, made for this person', async () => {
  const { status, body } = await ask({ mapId: 'map-1', worldId: 'w' });
  expect(status).toBe(200);
  const [, , universe, world, room] = body.path.split('/').map(decodeURIComponent);
  expect([universe, world]).toEqual(['bawes', 'h q']);
  expect(parseTryRoom(room)).toEqual({ from: 'try', mapId: 'map-1', who: tryTag('try', 'map-1', 'u-1') });
  // Only a world this person may make rooms in.
  expect(db.world.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'w', OR: expect.any(Array) });
});

it('refuses a visitor, a world they cannot make rooms in, and the list check for anyone but a super admin', async () => {
  signedIn.mockResolvedValueOnce(null);
  expect((await ask({ mapId: 'map-1', worldId: 'w' })).status).toBe(401);
  db.world.findFirst.mockResolvedValueOnce(null);
  expect((await ask({ mapId: 'map-1', worldId: 'other' })).status).toBe(403);
  expect((await ask({ mapId: 'map-1' })).status).toBe(403);
  expect((await ask({ mapId: 'map-1', from: 'check' })).status).toBe(404);
});

it('lets a super admin look at a hidden map from the list, in the world they were last in', async () => {
  signedIn.mockResolvedValue({ id: 'u-root', isSuperAdmin: true });
  db.roomAccess.findFirst.mockResolvedValue({ worldId: 'w' });
  db.world.findUnique.mockResolvedValue(WORLD);
  const { status, body } = await ask({ mapId: 'map-1', from: 'check' });
  expect(status).toBe(200);
  expect(db.roomTemplateMap.findFirst.mock.calls[0][0].where).toEqual({ id: 'map-1' });
  expect(body.path).toContain('_check-map-1-');
});

it('signs and accepts no list check without the key', async () => {
  delete process.env.ENCRYPTION_KEY;
  signedIn.mockResolvedValue({ id: 'u-root', isSuperAdmin: true });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  expect((await ask({ mapId: 'map-1', worldId: 'w', from: 'check' })).status).toBe(500);
  expect(tryTag('check', 'map-1', 'u-root')).toBeNull();
  expect(await isSuperAdminsAddress({ mapId: 'map-1', who: '0'.repeat(16) })).toBe(false);
  // A walk-through from the gallery is not signed with it.
  expect((await ask({ mapId: 'map-1', worldId: 'w' })).status).toBe(200);
});

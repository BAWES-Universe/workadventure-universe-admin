/**
 * GET /api/room-card: the card of a room link sent in chat says nothing about a room its reader may not enter, and a
 * private room answers exactly like one that does not exist.
 */
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/access-scope', () => ({ memberWorldIdsOf: jest.fn() }));
jest.mock('@/lib/db', () => ({
  prisma: {
    room: { findFirst: jest.fn() },
    ban: { findFirst: jest.fn(), findMany: jest.fn(async () => []) },
    worldMember: { findMany: jest.fn() },
    role: { findMany: jest.fn() },
  },
}));

import { NextRequest } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { memberWorldIdsOf } from '@/lib/access-scope';
import { prisma } from '@/lib/db';
import { GET, OPTIONS } from '@/app/api/room-card/route';
import { allowRoomCardAsk, ASKS_A_MINUTE } from '@/lib/room-card';

const findRoom = prisma.room.findFirst as jest.Mock;
const findBan = prisma.ban.findFirst as jest.Mock;

const PATH = '/@/bawes/bawes/diwaniya';
const me = { id: 'u-me', uuid: 'me', email: null, name: 'Me', tags: [], isSuperAdmin: false };

const room = ({ isPublic = true, mapUrl = null as string | null, wamUrl = null as string | null, preview = 'https://s3.example/diwaniya.webp' as string | null } = {}) => ({
  id: 'r1',
  name: 'Diwaniya',
  isPublic,
  enterRoleIds: [] as string[],
  mapUrl,
  wamUrl,
  templateMap: { previewImageUrl: preview, mapUrl: 'https://maps.example/a.tmj' },
  world: {
    id: 'w1',
    name: 'BAWES World',
    isPublic: true,
    universeId: 'v1',
    universe: { name: 'BAWES Universe', isPublic: true, ownerId: 'u-owner' },
  },
});

const ask = (path: string | null = PATH, headers: Record<string, string> = {}) =>
  new NextRequest(`http://orbit.test/api/room-card${path === null ? '' : `?path=${encodeURIComponent(path)}`}`, { headers });
const signedIn = { Authorization: 'Bearer session' };

const answer = async (request: NextRequest) => {
  const response = await GET(request);
  return { status: response.status, body: await response.json() };
};

const { PUBLIC_MAP_STORAGE_URL, PLAY_URL } = process.env;
afterAll(() => {
  for (const [name, value] of Object.entries({ PUBLIC_MAP_STORAGE_URL, PLAY_URL })) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeEach(() => {
  process.env.PUBLIC_MAP_STORAGE_URL = 'https://storage.example';
  process.env.PLAY_URL = 'https://play.example';
  jest.clearAllMocks();
  (getSessionUser as jest.Mock).mockResolvedValue(me);
  (memberWorldIdsOf as jest.Mock).mockResolvedValue(new Set());
  findRoom.mockResolvedValue(room());
  findBan.mockResolvedValue(null);
});

it('gives the card of a room the person may enter', async () => {
  expect(await answer(ask(PATH, signedIn))).toEqual({
    status: 200,
    body: {
      status: 'open',
      room: { id: 'r1', name: 'Diwaniya' },
      world: { name: 'BAWES World' },
      universe: { name: 'BAWES Universe' },
      pictureUrl: 'https://s3.example/diwaniya.webp',
      mapUrl: 'https://maps.example/a.tmj',
    },
  });
  expect(findRoom.mock.calls[0][0].where).toEqual({ slug: 'diwaniya', world: { slug: 'bawes', universe: { slug: 'bawes' } } });
});

it('answers a guest about a public room without reading who they are', async () => {
  expect((await answer(ask())).body.status).toBe('open');
  expect(getSessionUser).not.toHaveBeenCalled();
  expect(memberWorldIdsOf).not.toHaveBeenCalled();
});

it('gives a room open to chosen roles only to a member who has one', async () => {
  findRoom.mockResolvedValue({ ...room({ isPublic: false }), enterRoleIds: ['role-staff'] });
  (memberWorldIdsOf as jest.Mock).mockResolvedValue(new Set(['w1']));
  (prisma.role.findMany as jest.Mock).mockResolvedValue([{ id: 'role-staff', universeId: 'v1', key: 'staff', permissions: null }]);
  const member = (tags: string[]) =>
    (prisma.worldMember.findMany as jest.Mock).mockResolvedValue([{ userId: me.id, worldId: 'w1', tags, world: { universeId: 'v1' } }]);

  member([]);
  expect((await answer(ask(PATH, signedIn))).body).toEqual({ status: 'unavailable' });
  member(['staff']);
  expect((await answer(ask(PATH, signedIn))).body.status).toBe('open');
  expect(findRoom.mock.calls[0][0].select.enterRoleIds).toBe(true);
});

it('answers a private room exactly as a missing one', async () => {
  findRoom.mockResolvedValue(room({ isPublic: false }));
  const hidden = await answer(ask(PATH, signedIn));
  findRoom.mockResolvedValue(null);
  const missing = await answer(ask(PATH, signedIn));
  expect(hidden).toEqual({ status: 200, body: { status: 'unavailable' } });
  expect(missing).toEqual(hidden);
});

it('asks a guest to sign in for a private or a missing room', async () => {
  findRoom.mockResolvedValue(room({ isPublic: false }));
  expect((await answer(ask())).body).toEqual({ status: 'sign_in' });
  findRoom.mockResolvedValue(null);
  expect((await answer(ask())).body).toEqual({ status: 'sign_in' });
});

it('gives a member the card of a private room', async () => {
  findRoom.mockResolvedValue(room({ isPublic: false }));
  (memberWorldIdsOf as jest.Mock).mockResolvedValue(new Set(['w1']));
  expect((await answer(ask(PATH, signedIn))).body.status).toBe('open');
  expect(memberWorldIdsOf).toHaveBeenCalledWith('u-me', ['w1']);
});

it('gives nothing to somebody banned from the world, by account or address', async () => {
  findBan.mockResolvedValue({ id: 'ban' });
  expect((await answer(ask(PATH, { ...signedIn, 'x-forwarded-for': '203.0.113.7' }))).body).toEqual({ status: 'unavailable' });
  expect(findBan.mock.calls[0][0].where.AND[1]).toEqual({ OR: [{ userId: 'u-me' }, { ipAddress: '203.0.113.7' }] });
});

it("leaves out the template's picture for a room on its own map", async () => {
  findRoom.mockResolvedValue(room({ mapUrl: 'https://maps.example/other.tmj' }));
  expect((await answer(ask(PATH, signedIn))).body.pictureUrl).toBeNull();
});

it('gives the file the room opens: its saved file first, then its own map, then its template\'s', async () => {
  const mapUrlOf = async (made: ReturnType<typeof room>) => {
    findRoom.mockResolvedValue(made);
    return (await answer(ask(PATH, signedIn))).body.mapUrl;
  };
  const own = 'https://maps.example/other.tmj';
  const saved = 'https://storage.example/play.example/bawes/bawes/diwaniya/map.wam';
  expect(await mapUrlOf(room({ mapUrl: own, wamUrl: saved }))).toBe(saved);
  // Saved while the storage was at another address: the file is read where rooms are now
  expect(await mapUrlOf(room({ wamUrl: saved.replace('storage.example', 'before.example') }))).toBe(saved);
  expect(await mapUrlOf(room({ mapUrl: own }))).toBe(own);
  expect(await mapUrlOf(room())).toBe('https://maps.example/a.tmj');
  expect(await mapUrlOf({ ...room(), templateMap: null as never })).toBeNull();
});

it('refuses a session that has run out rather than answering as a guest', async () => {
  (getSessionUser as jest.Mock).mockResolvedValue(null);
  expect((await answer(ask(PATH, signedIn))).status).toBe(401);
  expect(findRoom).not.toHaveBeenCalled();
});

it('refuses what is not a room path', async () => {
  for (const path of [null, '', '/@/bawes/bawes', '/@/bawes/bawes/diwaniya/more', '/_/global/example.com/map.json', 'https://x.test/@/a/b/c']) {
    expect((await answer(ask(path, signedIn))).status).toBe(400);
  }
  expect(findRoom).not.toHaveBeenCalled();
});

describe('from the game', () => {
  const PLAY = 'https://play.example';
  const saved = process.env.NEXT_PUBLIC_PLAY_URL;
  beforeAll(() => {
    process.env.NEXT_PUBLIC_PLAY_URL = PLAY;
  });
  afterAll(() => {
    process.env.NEXT_PUBLIC_PLAY_URL = saved;
  });

  it("answers the game's own origin, with its CORS headers, and no other", async () => {
    const response = await GET(ask(PATH, { Origin: PLAY }));
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(PLAY);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect((await OPTIONS(new NextRequest('http://orbit.test/api/room-card', { method: 'OPTIONS', headers: { Origin: PLAY } }))).status).toBe(204);
    expect((await GET(ask(PATH, { Origin: 'https://evil.example' }))).status).toBe(403);
  });
});

it('refuses a path far longer than any room has, without looking it up', async () => {
  expect((await answer(ask(`/@/u/w/${'a'.repeat(1100)}`))).status).toBe(400);
  expect(findRoom).not.toHaveBeenCalled();
});

it('lets one address ask only so often, and leaves other addresses alone', async () => {
  const from = (address: string) => ask(PATH, { 'x-forwarded-for': address });
  for (let asked = 0; asked < ASKS_A_MINUTE; asked++) expect((await GET(from('192.0.2.77'))).status).toBe(200);
  findRoom.mockClear();

  const refused = await GET(from('192.0.2.77'));
  expect(refused.status).toBe(429);
  expect(refused.headers.get('Retry-After')).toBe('60');
  expect(findRoom).not.toHaveBeenCalled();
  expect((await GET(from('192.0.2.78'))).status).toBe(200);
});

it('counts afresh after a minute', () => {
  for (let asked = 0; asked < ASKS_A_MINUTE; asked++) expect(allowRoomCardAsk('198.51.100.1', 1_000)).toBe(true);
  expect(allowRoomCardAsk('198.51.100.1', 60_999)).toBe(false);
  expect(allowRoomCardAsk('198.51.100.1', 61_000)).toBe(true);
});

import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/map/route';
import { prisma } from '@/lib/db';
import { checkWamExistsDirect, safeWamExists, createWamFile } from '@/lib/map-storage';
import { validateAccessToken } from '@/lib/oidc';
import { tryRoomSlug } from '@/lib/try-map';

jest.mock('@/lib/db', () => ({
  prisma: { room: { findFirst: jest.fn(), update: jest.fn() }, roomTemplateMap: { findFirst: jest.fn() }, user: { findMany: jest.fn() } },
}));
jest.mock('@/lib/auth', () => ({ requireAuth: jest.fn() }));
// Only 'oidc-token' is a real sign-in; any other token is made up
jest.mock('@/lib/oidc', () => ({
  validateAccessToken: jest.fn(async (token: string) => (token === 'oidc-token' ? { sub: 'user-1' } : null)),
}));
jest.mock('@/lib/map-storage', () => ({
  ...jest.requireActual('@/lib/map-storage'),
  checkWamExistsDirect: jest.fn(async () => true),
  safeWamExists: jest.fn(async () => true),
  createWamFile: jest.fn(),
  getWamUrl: jest.fn(() => 'https://maps.example.test/secret-universe/secret-world/secret-room/map.wam'),
  getWamPath: jest.fn(() => 'secret-universe/secret-world/secret-room/map.wam'),
}));

const PLAY_URI = 'https://play.example.test/@/secret-universe/secret-world/secret-room';

function room(overrides: { room?: boolean; world?: boolean; universe?: boolean; owner?: { name: string | null; email: string } }) {
  return {
    id: 'room-1',
    slug: 'secret-room',
    name: 'Secret Room',
    mapUrl: 'https://maps.example.test/secret-map.tmj',
    wamUrl: null,
    isPublic: overrides.room ?? true,
    authenticationMandatory: false,
    world: {
      slug: 'secret-world',
      name: 'Secret World',
      isPublic: overrides.world ?? true,
      universe: {
        slug: 'secret-universe',
        name: 'Secret Universe',
        isPublic: overrides.universe ?? true,
        owner: overrides.owner ?? { name: 'Olivia Owner', email: 'olivia@example.test' },
      },
    },
  };
}

function call(accessToken?: string, gameServer = false, headers?: Record<string, string>) {
  const url = new URL('http://localhost:3333/api/map');
  url.searchParams.set('playUri', PLAY_URI);
  if (gameServer) url.searchParams.set('forGameServer', '1');
  if (accessToken) url.searchParams.set('accessToken', accessToken);
  return GET(new NextRequest(url, { headers }));
}

const SECRETS = ['Secret Room', 'Secret World', 'Secret Universe', 'secret-map', 'secret-room', 'secret-world', 'secret-universe', 'Olivia', 'olivia@example.test', 'map.wam'];

describe('map details of members-only rooms', () => {
  beforeAll(() => {
    process.env.PUBLIC_MAP_STORAGE_URL = 'https://maps.example.test';
    process.env.MAP_STORAGE_API_TOKEN = 'storage-token';
    process.env.PLAY_URL = 'https://play.example.test';
    process.env.BASE_START_MAP_URL = 'https://start.example.test/office.tmj';
    // A 'check' address of a hidden map is signed with it.
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    (safeWamExists as jest.Mock).mockResolvedValue(true);
  });

  describe.each([
    ['a private room', { room: false }],
    ['a private world', { world: false }],
    ['a private universe', { universe: false }],
  ])('%s', (_name, layers) => {
    beforeEach(() => {
      (prisma.room.findFirst as jest.Mock).mockResolvedValue(room(layers));
    });

    it('gives the game server the room and its file, so what people build there is saved', async () => {
      const json = await (await call(undefined, true)).json();
      expect(json.wamUrl).toContain('map.wam');
      expect(json.editable).toBeDefined();
      expect(json.group).toBe('secret-universe/secret-world');
      expect(json.authenticationMandatory).toBe(true);
      expect(validateAccessToken).not.toHaveBeenCalled();
      // Only what it runs the room on: no name of the room, its world, universe or owner.
      expect(Object.keys(json).sort()).toEqual(['authenticationMandatory', 'editable', 'group', 'policy', 'wamUrl']);
    });

    it('knows the game server released before it said so, and no other caller for it', async () => {
      // What that release sends: plain JSON, no language, no player.
      expect((await (await call(undefined, false, { accept: 'application/json' })).json()).wamUrl).toContain('map.wam');
      // What the server that asks for visitors sends always names a language, and takes more than plain JSON.
      for (const headers of [
        { accept: 'application/json, text/plain, */*', 'accept-language': 'en' },
        { accept: 'application/json, text/plain, */*' },
        { accept: 'application/json', 'accept-language': '' },
      ]) {
        expect((await (await call(undefined, false, headers as Record<string, string>)).json()).wamUrl).toBeUndefined();
      }
      // With a player's token it is a question about that player, whatever the headers.
      expect((await (await call('made-up', false, { accept: 'application/json' })).json()).wamUrl).toBeUndefined();
    });

    it('tells someone who has not signed in only to sign in: no names, owner or addresses', async () => {
      const res = await call();
      const json = await res.json();
      expect(res.status).toBe(200);
      expect(json.authenticationMandatory).toBe(true);
      const text = JSON.stringify(json);
      SECRETS.forEach((secret) => expect(text).not.toContain(secret));
      expect(json.wamUrl).toBeUndefined();
      expect(json.roomName).toBeUndefined();
    });

    it('treats a made-up token like no token', async () => {
      const res = await call('made-up-token');
      const json = await res.json();
      expect(json.authenticationMandatory).toBe(true);
      SECRETS.forEach((secret) => expect(JSON.stringify(json)).not.toContain(secret));
      expect(validateAccessToken).toHaveBeenCalledWith('made-up-token');
      expect(checkWamExistsDirect).not.toHaveBeenCalled();
      expect(safeWamExists).not.toHaveBeenCalled();
      expect(createWamFile).not.toHaveBeenCalled();
    });

    it('does not look up, create or write a map file for someone who has not signed in', async () => {
      await call();
      expect(checkWamExistsDirect).not.toHaveBeenCalled();
      expect(safeWamExists).not.toHaveBeenCalled();
      expect(createWamFile).not.toHaveBeenCalled();
      expect(prisma.room.update).not.toHaveBeenCalled();
    });

    it('gives the full details to somebody who has signed in, so Orbit can then decide whether they may enter', async () => {
      const res = await call('oidc-token');
      const json = await res.json();
      expect(json.wamUrl).toBe('https://maps.example.test/secret-universe/secret-world/secret-room/map.wam');
      expect(json.roomName).toBe('Secret Room');
      expect(json.authenticationMandatory).toBe(true);
      expect(json.metatags.title).toContain('Secret World');
    });
  });

  it('tells the game server about a public room what it tells anybody', async () => {
    (prisma.room.findFirst as jest.Mock).mockResolvedValue(room({}));
    expect((await (await call(undefined, true)).json()).roomName).toBe('Secret Room');
  });

  it('keeps showing a public room to everyone, signed in or not', async () => {
    (prisma.room.findFirst as jest.Mock).mockResolvedValue(room({}));
    const json = await (await call()).json();
    expect(json.roomName).toBe('Secret Room');
    expect(json.authenticationMandatory).toBe(false);
    expect(json.wamUrl).toContain('map.wam');
  });

  it('never publishes the owner\'s email, even when the owner has no name', async () => {
    (prisma.room.findFirst as jest.Mock).mockResolvedValue(room({ owner: { name: null, email: 'olivia@example.test' } }));
    const json = await (await call()).json();
    expect(JSON.stringify(json)).not.toContain('olivia@example.test');
    expect(json.metatags.author).toBe('Universe');
  });
});

describe('"Walk through it first": an address with no room behind it', () => {
  const tried = `https://play.example.test/@/u/w/${tryRoomSlug('try', 'map-1', 'u-1')}`;
  const open = async (accessToken?: string) => {
    const url = new URL('http://localhost:3333/api/map');
    url.searchParams.set('playUri', tried);
    if (accessToken) url.searchParams.set('accessToken', accessToken);
    return (await GET(new NextRequest(url))).json();
  };
  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.room.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.roomTemplateMap.findFirst as jest.Mock).mockResolvedValue({ id: 'map-1', name: 'Tea Garden', mapUrl: 'https://x/tea.tmj' });
  });

  it('opens the listed map by its own link, with no room file and nothing to edit', async () => {
    const details = await open('oidc-token');
    expect(details).toMatchObject({ mapUrl: 'https://x/tea.tmj', roomName: 'Tea Garden', editable: false, authenticationMandatory: true, group: null });
    expect(details.wamUrl).toBeUndefined();
    expect(createWamFile).not.toHaveBeenCalled();
    expect(prisma.room.update).not.toHaveBeenCalled();
  });

  it('gives the game server the map being walked through, not the start map', async () => {
    (prisma.room.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.roomTemplateMap.findFirst as jest.Mock).mockResolvedValue({ id: 'map-1', name: 'Tea Garden', mapUrl: 'https://x/tea.tmj' });
    const url = new URL('http://localhost:3333/api/map');
    url.searchParams.set('playUri', `https://play.example.test/@/secret-universe/secret-world/${tryRoomSlug('try', 'map-1', 'u')}`);
    url.searchParams.set('forGameServer', '1');
    const json = await (await GET(new NextRequest(url))).json();
    expect(json.mapUrl).toBe('https://x/tea.tmj');
    expect(json.wamUrl).toBeUndefined();
  });

  it('opens a hidden map for the game server only at an address Orbit gave a super admin', async () => {
    process.env.SUPER_ADMINS = 'Root@Example.test';
    (prisma.user.findMany as jest.Mock).mockResolvedValue([{ id: 'u-root', email: 'root@example.test' }]);
    const ask = async (slug: string) => {
      const url = new URL('http://localhost:3333/api/map');
      url.searchParams.set('playUri', `https://play.example.test/@/secret-universe/secret-world/${slug}`);
      url.searchParams.set('forGameServer', '1');
      return (await (await GET(new NextRequest(url))).json()).mapUrl;
    };
    expect(await ask(tryRoomSlug('check', 'map-1', 'u-root'))).toBe('https://x/tea.tmj');
    // Made up: somebody else's, another map's, or worked out without Orbit's key.
    const unsigned = createHash('sha256').update('walk-through:u-root').digest('hex').slice(0, 16);
    for (const slug of [tryRoomSlug('check', 'map-1', 'u-other'), tryRoomSlug('check', 'map-2', 'u-root').replace('map-2', 'map-1'), `_check-map-1-${unsigned}`]) {
      expect(await ask(slug)).toBe('https://start.example.test/office.tmj');
    }
    delete process.env.SUPER_ADMINS;
  });

  it('tells somebody who has not signed in nothing about the map', async () => {
    const details = await open('made-up');
    expect(details.authenticationMandatory).toBe(true);
    expect(JSON.stringify(details)).not.toContain('tea');
    expect(prisma.roomTemplateMap.findFirst).not.toHaveBeenCalled();
  });

  it('is the start map once the map is off the list', async () => {
    (prisma.roomTemplateMap.findFirst as jest.Mock).mockResolvedValue(null);
    expect((await open('oidc-token')).mapUrl).not.toContain('tea');
  });
});

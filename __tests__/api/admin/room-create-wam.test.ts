import { NextRequest } from 'next/server';
import { POST } from '@/app/api/admin/rooms/route';
import { prisma } from '@/lib/db';

jest.mock('@/lib/auth', () => ({ requireAuth: jest.fn() }));
jest.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: jest.fn(async () => [{ id: 'w' }]),
    $executeRaw: jest.fn(),
    $transaction: (save: (tx: unknown) => Promise<unknown>) => save(prisma),
    world: { findUnique: jest.fn(async () => ({ slug: 'hq', universe: { slug: 'acme' } })) },
    room: { findUnique: jest.fn(async () => null), create: jest.fn(async () => ({ id: 'new' })) },
  },
}));

function create(slug = 'lounge') {
  return POST(new NextRequest('https://orbit.example.test/api/admin/rooms', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + process.env.ADMIN_API_TOKEN },
    body: JSON.stringify({
      worldId: '02970266-f69e-4f40-b547-9394c94752c2', name: 'Lounge', slug,
      mapUrl: 'https://maps.example.test/new.tmj',
    }),
  }));
}

describe('a new room must not inherit another room’s map file', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.replaceProperty(process, 'env', {
      ...process.env, PUBLIC_MAP_STORAGE_URL: 'https://storage.example.test', MAP_STORAGE_API_TOKEN: 'test',
      PLAY_URL: 'https://play.example.test', DEFAULT_DOMAIN: 'rooms.example.test',
    });
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([[200, 409], [503, 503], [403, 503]])('refuses the reserved address on HEAD %i', async (status, expected) => {
    jest.mocked(fetch).mockResolvedValue(new Response(null, { status }));
    const response = await create();
    expect(response.status).toBe(expected);
    expect(prisma.room.create).toHaveBeenCalledTimes(1);
    expect(jest.mocked(prisma.room.create).mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(fetch).mock.invocationCallOrder[0]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('https://storage.example.test/play.example.test/acme/hq/lounge/map.wam',
      expect.objectContaining({ method: 'HEAD' }));
  });

  it('allows a direct 404 and leaves creation of the file to the first visit', async () => {
    delete process.env.DEFAULT_DOMAIN;
    jest.mocked(fetch).mockResolvedValue(new Response(null, { headers: { 'x-powered-by': 'Express' }, status: 404 }));
    expect((await create()).status).toBe(201);
    expect(prisma.room.create).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('https://storage.example.test/play.example.test/acme/hq/lounge/map.wam',
      expect.objectContaining({ method: 'HEAD' }));
  });

  it('does not contact storage for an existing room or an ambiguous path', async () => {
    (prisma.room.findUnique as jest.Mock).mockResolvedValueOnce({ id: 'existing' });
    expect((await create()).status).toBe(409);
    expect((await create('../other')).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    expect(prisma.room.create).not.toHaveBeenCalled();
  });

  it.each(['_try-map-0123456789abcdef', '_check-anything'])('keeps %s for walking through a map: no room may take it', async (slug) => {
    expect((await create(slug)).status).toBe(400);
    expect(prisma.room.create).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a changed parent address before contacting storage', async () => {
    jest.mocked(prisma.$queryRaw).mockResolvedValueOnce([]);
    const response = await create();
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain('world address changed');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('still creates rooms when map storage is not configured', async () => {
    delete process.env.PUBLIC_MAP_STORAGE_URL;
    expect((await create()).status).toBe(201);
    expect(fetch).not.toHaveBeenCalled();
  });
});

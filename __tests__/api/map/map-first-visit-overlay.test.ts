/**
 * The first visit to a room (GET /api/map) creates the room's editable layer only when map-storage clearly says it is
 * missing, under the per-room lock, and looks again once the lock is held (Orbit #1109 / PR #1116). Made-up data only,
 * against an in-memory map-storage.
 */
import { NextRequest } from 'next/server';
import { fakeMapStorage, STORAGE_URL } from '../../helpers/fake-map-storage';

jest.mock('@/lib/db', () => ({
  prisma: {
    room: { findFirst: jest.fn(), update: jest.fn() },
    $transaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work({ $executeRaw: jest.fn(), $executeRawUnsafe: jest.fn() })),
  },
}));
jest.mock('@/lib/auth', () => ({ requireAuth: jest.fn() }));
jest.mock('@/lib/oidc', () => ({ validateAccessToken: jest.fn(async () => null) }));

import { prisma } from '@/lib/db';
import { GET } from '@/app/api/map/route';

const WAM_PATH = 'play.example.test/acme/main/lounge/map.wam';
const MAP = 'https://maps.example.test/lounge.tmj';
const furnished = { version: '2.0.0', mapUrl: MAP, entities: { 'chair-1': { x: 1, y: 1 } }, areas: [], entityCollections: [], metadata: {} };

const visit = async () => {
  (prisma.room.findFirst as jest.Mock).mockResolvedValue({
    id: 'room-1', slug: 'lounge', name: 'Lounge', mapUrl: MAP, wamUrl: null, isPublic: true, authenticationMandatory: false,
    world: { slug: 'main', name: 'Main', isPublic: true, universe: { slug: 'acme', name: 'Acme', isPublic: true, owner: { name: 'Owner' } } },
  });
  const url = new URL('http://localhost:3333/api/map');
  url.searchParams.set('playUri', 'https://play.example.test/@/acme/main/lounge');
  return (await GET(new NextRequest(url))).json();
};

let storage: ReturnType<typeof fakeMapStorage>;
const realFetch = global.fetch;
const useStorage = (next: ReturnType<typeof fakeMapStorage>) => {
  storage = next;
  global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
};

beforeEach(() => {
  process.env.PUBLIC_MAP_STORAGE_URL = STORAGE_URL;
  process.env.MAP_STORAGE_API_TOKEN = 'storage-token';
  process.env.PLAY_URL = 'https://play.example.test';
  process.env.DEFAULT_DOMAIN = 'play.example.test';
  (prisma.room.update as jest.Mock).mockReset();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  useStorage(fakeMapStorage());
});
afterEach(() => {
  global.fetch = realFetch;
  jest.restoreAllMocks();
});

describe('first visit to a room', () => {
  it('creates the overlay once when map-storage clearly says it is missing', async () => {
    const details = await visit();
    expect(storage.writes().map((call) => `${call.method} ${call.path}`)).toEqual([`PUT ${WAM_PATH}`]);
    expect(details.wamUrl).toContain(WAM_PATH);
  });

  it('leaves a furnished overlay alone', async () => {
    useStorage(fakeMapStorage({ [WAM_PATH]: furnished }));
    await visit();
    expect(storage.writes()).toEqual([]);
    expect(storage.read(WAM_PATH)).toEqual(furnished);
  });

  it('looks again once it holds the lock: a file created in between is kept', async () => {
    let looks = 0;
    storage.hooks.beforeRequest = (call) => {
      if (call.method === 'HEAD' && call.path === WAM_PATH && ++looks === 2) storage.seed(WAM_PATH, furnished);
    };
    const details = await visit();
    expect(storage.writes()).toEqual([]);
    expect(storage.read(WAM_PATH)).toEqual(furnished);
    expect(details.wamUrl).toContain(WAM_PATH);
  });

  it('writes nothing when storage cannot say (a 503 is not "missing"), and falls back to the map link', async () => {
    const writes: string[] = [];
    global.fetch = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (['PUT', 'PATCH'].includes((init?.method ?? '').toUpperCase())) writes.push('write');
      return new Response('overloaded', { status: 503 });
    }) as unknown as typeof fetch;
    const details = await visit();
    expect(writes).toEqual([]);
    expect(details.wamUrl).toBeUndefined();
    expect(details.mapUrl).toBe(MAP);
  });
});

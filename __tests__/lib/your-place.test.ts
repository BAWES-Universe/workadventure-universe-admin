/** @jest-environment node */
const findMap = jest.fn();
const findRoom = jest.fn();
const createRoom = jest.fn();
const updateUser = jest.fn();
jest.mock('@/lib/db', () => ({
  prisma: {
    roomTemplateMap: { findFirst: (...a: unknown[]) => findMap(...a) },
    room: { findFirst: (...a: unknown[]) => findRoom(...a) },
    user: { update: (...a: unknown[]) => updateUser(...a) },
  },
}));
const ownWorld = jest.fn();
jest.mock('@/lib/first-place', () => ({
  ownWorld: (...a: unknown[]) => ownWorld(...a),
  calledBy: (name?: string | null) => name?.split(' ')[0] || null,
}));
jest.mock('@/lib/room-wam', () => ({
  RoomAddressError: class extends Error {
    constructor(public status: number, message: string) {
      super(message);
    }
  },
  reserveRoomAddress: (_db: unknown, _u: string, _w: string, _r: string, save: (tx: unknown) => unknown) =>
    save({ room: { create: (...a: unknown[]) => createRoom(...a) }, user: { update: (...a: unknown[]) => updateUser(...a) } }),
}));
jest.mock('@/lib/system-user', () => ({ startRoomPath: () => '@/bawes/hq/lobby' }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

import { captureException } from '@sentry/nextjs';
import { placeAreas } from '@/lib/place-door';
import { makeYourPlace } from '@/lib/your-place';

const MAP = { id: 'map-1', mapUrl: 'https://maps.example/templates/r1/research-observatory/map32/map.tmj' };

beforeEach(() => {
  jest.clearAllMocks();
  findMap.mockResolvedValue(MAP);
  findRoom.mockResolvedValue(null);
  ownWorld.mockResolvedValue({ id: 'w1', slug: 'main', universe: { slug: 'sara' } });
});

describe('your place', () => {
  it('is a members only room in a world of their own', async () => {
    await makeYourPlace({ id: 'u1', name: 'Sara Ali' });
    expect(ownWorld).toHaveBeenCalledWith({ id: 'u1', name: 'Sara Ali' }, expect.anything(), { ownedOnly: true });
    expect(createRoom).toHaveBeenCalledWith({
      data: expect.objectContaining({
        worldId: 'w1', slug: 'my-place', name: "Sara's place", isPublic: false, isPlace: true, mapUrl: MAP.mapUrl,
      }),
    });
  });

  it('is made once', async () => {
    findRoom.mockResolvedValue({ id: 'r1' });
    await makeYourPlace({ id: 'u1' });
    expect(createRoom).not.toHaveBeenCalled();
  });

  it('never stops someone signing up, and leaves them due one for next time', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    ownWorld.mockRejectedValue(new Error('down'));
    await expect(makeYourPlace({ id: 'u1' })).resolves.toBeUndefined();
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('reports nothing when another request made it at the same moment', async () => {
    findRoom.mockResolvedValueOnce(null).mockResolvedValue({ id: 'r1' });
    createRoom.mockRejectedValueOnce(new Error('Room address already in use.'));
    await makeYourPlace({ id: 'u1' });
    expect(captureException).not.toHaveBeenCalled();
    expect(updateUser).toHaveBeenCalledWith({ where: { id: 'u1' }, data: { placeDue: false } });
  });

  it('takes the next address when its own is already used', async () => {
    createRoom.mockRejectedValueOnce(Object.assign(new Error('taken'), { code: 'P2002' }));
    await makeYourPlace({ id: 'u2' });
    expect(createRoom.mock.calls.map(([call]) => call.data.slug)).toEqual(['my-place', 'my-place-2']);
    expect(captureException).not.toHaveBeenCalled();
    expect(updateUser).toHaveBeenCalledWith({ where: { id: 'u2' }, data: { placeDue: false } });
  });

  it('reports an account that keeps failing once, and keeps trying', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    ownWorld.mockRejectedValue(new Error('down'));
    await makeYourPlace({ id: 'u3' });
    await makeYourPlace({ id: 'u3' });
    expect(ownWorld).toHaveBeenCalledTimes(2);
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it('is not due again once made', async () => {
    await makeYourPlace({ id: 'u1' });
    expect(updateUser).toHaveBeenCalledWith({ where: { id: 'u1' }, data: { placeDue: false } });
  });

  it('opens a full start address as written, as the front page does', () => {
    process.env.START_ROOM_URL = 'https://play-b.example/@/bawes/hq/lobby';
    const [door] = placeAreas(MAP.mapUrl) as { properties: { url: string }[] }[];
    delete process.env.START_ROOM_URL;
    expect(door.properties[0].url).toBe('https://play-b.example/@/bawes/hq/lobby');
  });

  it('starts with a door to Headquarters, on the map it was measured on', () => {
    const [door] = placeAreas(MAP.mapUrl) as { properties: { url: string; door: { label: string } }[] }[];
    expect(door.properties[0]).toMatchObject({ type: 'exit', url: '/@/bawes/hq/lobby', door: { label: 'Headquarters' } });
    expect(placeAreas('https://maps.example/another/map.tmj')).toEqual([]);
  });
});

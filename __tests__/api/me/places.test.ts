import { NextRequest } from 'next/server';

const mockUser = jest.fn();
const places = { myPlaces: jest.fn(), placeAt: jest.fn(), placesOfUniverse: jest.fn(), searchPlaces: jest.fn(), starRoom: jest.fn(), starUniverse: jest.fn(), starWorld: jest.fn() };
const open = { openPlaces: jest.fn(), openPlacesAtAGlance: jest.fn() };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: () => mockUser() }));
jest.mock('@/lib/my-places', () => ({
  myPlaces: (...args: unknown[]) => places.myPlaces(...args),
  placeAt: (...args: unknown[]) => places.placeAt(...args),
  placesOfUniverse: (...args: unknown[]) => places.placesOfUniverse(...args),
  searchPlaces: (...args: unknown[]) => places.searchPlaces(...args),
  starRoom: (...args: unknown[]) => places.starRoom(...args),
  starUniverse: (...args: unknown[]) => places.starUniverse(...args),
  starWorld: (...args: unknown[]) => places.starWorld(...args),
}));

jest.mock('@/lib/open-places', () => ({
  openPlaces: (...args: unknown[]) => open.openPlaces(...args),
  openPlacesAtAGlance: (...args: unknown[]) => open.openPlacesAtAGlance(...args),
}));
import { GET, OPTIONS } from '@/app/api/me/places/route';
import { DELETE, PUT } from '@/app/api/me/places/stars/[roomId]/route';
import { DELETE as UNSTAR_UNIVERSE, PUT as STAR_UNIVERSE } from '@/app/api/me/universes/[universeId]/star/route';

const ME = { id: 'me' };
const ask = (query = '', headers: Record<string, string> = {}) => GET(new NextRequest(`http://localhost/api/me/places${query}`, { headers }));
const star = (handler: typeof PUT, headers: Record<string, string> = {}) =>
  handler(new NextRequest('http://localhost/api/me/places/stars/r1', { method: 'PUT', headers }), { params: Promise.resolve({ roomId: 'r1' }) });

const starOfUniverse = (handler: typeof STAR_UNIVERSE, headers: Record<string, string> = {}) =>
  handler(new NextRequest('http://localhost/api/me/universes/u1/star', { method: 'PUT', headers }), { params: Promise.resolve({ universeId: 'u1' }) });

beforeEach(() => {
  jest.clearAllMocks();
  mockUser.mockResolvedValue(ME);
});

it('answers your places, one universe or a search, by what was asked', async () => {
  places.myPlaces.mockResolvedValue({ universes: [], starred: [], recent: [] });
  places.placesOfUniverse.mockResolvedValue({ universe: { id: 'u1' }, worlds: [] });
  places.searchPlaces.mockResolvedValue({ universes: [], rooms: [], people: [] });
  open.openPlacesAtAGlance.mockResolvedValue({ popular: [], open: { rooms: 389, worlds: 142, universes: 64 } });
  expect(await (await ask()).json()).toEqual({ universes: [], starred: [], recent: [], popular: [], open: { rooms: 389, worlds: 142, universes: 64 } });
  expect(await (await ask('?universe=u1')).json()).toEqual({ universe: { id: 'u1' }, worlds: [] });
  expect(places.placesOfUniverse).toHaveBeenCalledWith(ME, 'u1');
  await ask(`?q=${'a'.repeat(300)}`);
  expect(places.searchPlaces).toHaveBeenCalledWith(ME, 'a'.repeat(100));
});

it('says there is no such universe or room, whether it is private or not there', async () => {
  places.placesOfUniverse.mockResolvedValue(null);
  places.starRoom.mockResolvedValue(null);
  expect((await ask('?universe=u1')).status).toBe(404);
  expect((await star(PUT)).status).toBe(404);
});

it('stars and takes back', async () => {
  places.starRoom.mockResolvedValue({ starred: true, stars: 1 });
  expect((await star(PUT)).status).toBe(200);
  expect(places.starRoom).toHaveBeenLastCalledWith(ME, 'r1', true);
  await star(DELETE);
  expect(places.starRoom).toHaveBeenLastCalledWith(ME, 'r1', false);
});

it('answers one room by its address, and says none when there is none you may see', async () => {
  places.placeAt.mockResolvedValueOnce({ id: 'r1' }).mockResolvedValueOnce(null);
  expect(await (await ask('?room=%2F%40%2Fa%2Fb%2Fc')).json()).toEqual({ room: { id: 'r1' } });
  expect(places.placeAt).toHaveBeenCalledWith(ME, '/@/a/b/c');
  expect(await (await ask('?room=%2F%40%2Fa%2Fb%2Fd')).json()).toEqual({ room: null });
});

it('stars a universe and takes that back', async () => {
  places.starUniverse.mockResolvedValue({ starred: true });
  expect((await starOfUniverse(STAR_UNIVERSE)).status).toBe(200);
  expect(places.starUniverse).toHaveBeenLastCalledWith(ME, 'u1', true);
  await starOfUniverse(UNSTAR_UNIVERSE);
  expect(places.starUniverse).toHaveBeenLastCalledWith(ME, 'u1', false);
  places.starUniverse.mockResolvedValue(null);
  expect((await starOfUniverse(STAR_UNIVERSE)).status).toBe(404);
});

it('refuses someone who is not signed in, and a page of another site', async () => {
  const stranger = { origin: 'https://elsewhere.example' };
  expect((await ask('', stranger)).status).toBe(403);
  expect((await star(PUT, stranger)).status).toBe(403);
  expect((await starOfUniverse(STAR_UNIVERSE, stranger)).status).toBe(403);
  expect((await OPTIONS(new NextRequest('http://localhost/api/me/places', { method: 'OPTIONS', headers: stranger }))).status).toBe(403);
  mockUser.mockResolvedValue(null);
  expect((await ask()).status).toBe(401);
  expect((await star(PUT)).status).toBe(401);
  expect((await starOfUniverse(STAR_UNIVERSE)).status).toBe(401);
  expect(places.starRoom).not.toHaveBeenCalled();
});

it('pages through the places open to everyone', async () => {
  open.openPlaces.mockResolvedValue({ kind: 'worlds', total: 0, places: [] });
  expect(await (await ask('?open=worlds&sort=new&page=2')).json()).toEqual({ kind: 'worlds', total: 0, places: [] });
  expect(open.openPlaces).toHaveBeenLastCalledWith(ME, 'worlds', 'new', 2);
  await ask('?open=rooms&sort=best&page=-3');
  expect(open.openPlaces).toHaveBeenLastCalledWith(ME, 'rooms', 'popular', 1);
  expect((await ask('?open=people')).status).toBe(400);
});

/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import PickableMapsPage from '@/app/admin/templates/maps/page';
import { WorkAdventureContext } from '@/app/admin/workadventure-context';

jest.mock('next/navigation', () => {
  // One router, as Next gives: a new one on every render would make the page load again and again.
  const router = { push: jest.fn(), replace: jest.fn() };
  return { useRouter: () => router };
});
const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
jest.mock('@/lib/map-picture', () => ({
  ...jest.requireActual('@/lib/map-picture'),
  readMap: jest.fn(async (url: string) => ({ images: [url.replace('.tmj', '.png')] })),
  findMissing: jest.fn(async (urls: string[]) => urls.filter((url) => url.includes('broken'))),
}));

const row = (id: string, name: string, extra: object = {}) => ({
  id,
  name,
  description: `${name} in full.`,
  mapUrl: `https://x/${id}.tmj`,
  previewImageUrl: null,
  isActive: true,
  createdAt: '2026-01-01T00:00:00Z',
  template: { id: 't', name: 'T', category: { name: 'Learn' } },
  _count: { rooms: 0 },
  rooms: [],
  ...extra,
});
const ring = { mapUrl: 'https://x/space.tmj', isActive: false };
const room = { id: 'r1', name: 'Lobby', world: { name: 'HQ', universe: { name: 'BAWES' } } };
const ROWS = [
  row('olive', 'Olive Academy'),
  row('broken', 'Old Draft'),
  row('standard', 'Green ring in space', { ...ring, _count: { rooms: 1 } }),
  row('lounge', 'Green ring in space', ring),
];
const ok = (body: unknown) => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation((url: string) => {
    if (url === '/api/auth/me') return ok({ user: { isSuperAdmin: true } });
    if (url === '/api/admin/templates/maps') return ok({ maps: ROWS });
    if (url === '/api/admin/templates') return ok({ templates: [] });
    // The rooms of the line's entries, two pages of them.
    if (url.startsWith('/api/admin/templates/maps/rooms?')) {
      return ok({ rooms: url.endsWith('skip=0') ? [room] : [{ ...room, id: 'r2', name: 'Library' }], total: 2 });
    }
    return ok({});
  });
});

describe('Maps people can pick', () => {
  it('lists each map once, says which do not load, and names the rooms on one', async () => {
    render(<PickableMapsPage />);
    expect(await screen.findByText('2 shown, 1 hidden. 1 does not load fully.')).toBeTruthy();
    expect(screen.getByText('Does not load fully')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Green ring in space Used in 1 room/ }));
    const look = screen.getAllByText('1 room uses it and keeps it')[0];
    expect(look).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'See the rooms' })[0]);
    const rooms = within(await screen.findByRole('dialog', { name: 'Rooms on Green ring in space' }));
    expect(await rooms.findByText('Lobby')).toBeTruthy();
    fireEvent.click(rooms.getByRole('button', { name: 'Show more (1 left)' }));
    expect(await rooms.findByText('Library')).toBeTruthy();
    expect(rooms.getByText('Lobby')).toBeTruthy();
    expect(rooms.queryByRole('button', { name: /Show more/ })).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/templates/maps/rooms?maps=standard%2Clounge&skip=1');
  });

  it('hides a map with one tap, and shows a retired one again as a single entry', async () => {
    render(<PickableMapsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Hide Olive Academy' }));
    const puts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url, init]) => [url, JSON.parse(init.body)]);
    await waitFor(() => expect(puts()).toEqual([['/api/admin/templates/maps/olive', { isActive: false }]]));
    fetchMock.mockClear();
    await waitFor(() => expect((screen.getByRole('button', { name: 'Show Green ring in space' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Show Green ring in space' }));
    await waitFor(() => expect(puts()).toEqual([['/api/admin/templates/maps/standard', { isActive: true }]]));
  });

  it('moves the rooms of the old map back after asking', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === '/api/auth/me') return ok({ user: { isSuperAdmin: true } });
      if (url === '/api/admin/templates/maps') {
        const own = 'https://bawes-universe.github.io/universe-maps/templates/green-ring/space.tmj';
        return ok({ maps: ROWS.map((map) => (map.mapUrl === ring.mapUrl ? { ...map, mapUrl: own } : map)) });
      }
      return ok({ rooms: 1 });
    });
    render(<PickableMapsPage />);
    const more = await screen.findByRole('button', { name: /More.*Green ring in space/ });
    fireEvent.keyDown(more, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move its rooms back to the old page' }));
    const dialog = await screen.findByRole('dialog', { name: 'Move the rooms back?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move them back' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/admin/templates/maps/old-map', { method: 'DELETE' }),
    );
  });

  it('walks a super admin through a map, hidden or not, when inside the game', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === '/api/auth/me') return ok({ user: { isSuperAdmin: true } });
      if (url === '/api/admin/templates/maps') return ok({ maps: ROWS });
      if (url === '/api/templates/gallery/try') return ok({ path: '/@/u/w/_check-standard-0123456789abcdef' });
      return ok({ templates: [] });
    });
    const navigateToRoom = jest.fn(async () => undefined);
    render(
      <WorkAdventureContext.Provider value={{ wa: {} as never, isReady: true, isLoading: false, error: null, navigateToRoom }}>
        <PickableMapsPage />
      </WorkAdventureContext.Provider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Green ring in space Used in 1 room/ }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Walk through it' })[0]);
    await waitFor(() => expect(navigateToRoom).toHaveBeenCalledWith('/@/u/w/_check-standard-0123456789abcdef'));
    const [, init] = fetchMock.mock.calls.find(([url]) => url === '/api/templates/gallery/try')!;
    expect(JSON.parse(init.body)).toEqual({ mapId: 'standard', from: 'check' });
  });
});

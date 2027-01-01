/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import NewWorldPage from '@/app/admin/worlds/new/page';
import NewUniversePage from '@/app/admin/universes/new/page';
import NewRoomPage from '@/app/admin/rooms/new/page';
import { AdminBootstrapProvider, type AdminBootstrap } from '@/app/admin/admin-bootstrap-context';
import { DRAFT_KEY_PREFIX, FORM_DRAFT_VERSION, readDraft, upgradeFormDraft } from '@/lib/drafts';

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

let search = new URLSearchParams();
const replace = jest.fn();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace, back: jest.fn(), prefetch: jest.fn() }),
  useSearchParams: () => search,
}));

const fetchMock = jest.fn();
const TEA = '11111111-2222-3333-4444-555555555555';
const SOUK = '99999999-2222-3333-4444-555555555555';
const listedMap = (id: string, name: string) => ({
  id, name, tagline: `${name} line`, description: null, mapUrl: `https://maps.example.com/${id}.tmj`,
  previewImageUrl: null, sizeLabel: null, category: { slug: 'social', name: 'Meet' },
});
jest.mock('@/lib/client-auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));

// Radix's checkbox measures itself; jsdom has no ResizeObserver.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= ResizeObserverStub;

const ok = (body: unknown) => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });

function route(routes: Record<string, unknown>, created: unknown = { id: 'new-id' }) {
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return ok(created);
    const path = url.split('?')[0];
    if (path === '/api/auth/me') return ok({ user: { id: 'me' } });
    return ok(routes[path] ?? {});
  });
}

function posted(path: string) {
  const call = fetchMock.mock.calls.find(([url, init]) => url === path && init?.method === 'POST');
  return call ? JSON.parse(call[1].body) : null;
}

const UNIVERSE_A = { id: 'ua', name: 'Alpha', slug: 'alpha' };
const UNIVERSE_B = { id: 'ub', name: 'Beta', slug: 'beta' };

beforeEach(() => {
  // The public list of maps is read with a plain request.
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ maps: [listedMap(SOUK, 'Lantern Souk'), listedMap(TEA, 'Tea Garden')] }),
  }) as unknown as typeof fetch;
  window.matchMedia = jest.fn().mockReturnValue({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() });
  fetchMock.mockReset();
  replace.mockReset();
  search = new URLSearchParams();
  window.sessionStorage.clear();
});

describe('New world without a universe in the address', () => {
  it('loads the universes you own', async () => {
    route({ '/api/admin/universes': { universes: [UNIVERSE_A] } });
    render(<NewWorldPage />);
    await screen.findByRole('link', { name: 'Alpha' });
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/admin/universes?scope=my&limit=100')).toBe(true);
  });

  it('with none, leads to creating a universe that then continues to the world', async () => {
    route({ '/api/admin/universes': { universes: [] } });
    render(<NewWorldPage />);
    const empty = await screen.findByTestId('world-needs-universe');
    expect(empty.getAttribute('href')).toBe('/admin/universes/new?next=world');
    expect(screen.queryByRole('button', { name: 'Create world' })).toBeNull();
    expect(screen.queryByText(/Universe ID is required/)).toBeNull();
  });

  it('with one, chooses it without asking', async () => {
    route({ '/api/admin/universes': { universes: [UNIVERSE_A] } });
    render(<NewWorldPage />);
    await screen.findByRole('link', { name: 'Alpha' });
    expect(screen.queryAllByRole('radio')).toHaveLength(0);
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Head Office' } });
    expect(screen.getByText('/@/alpha/head-office/…')).toBeTruthy();
    const create = screen.getByRole('button', { name: 'Create world' });
    expect((create as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(create);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin/worlds/new-id'));
    expect(posted('/api/admin/worlds')).toMatchObject({ universeId: 'ua', name: 'Head Office', slug: 'head-office' });
    expect(posted('/api/admin/worlds')).not.toHaveProperty('addressEdited');
  });

  it('with several, asks which one', async () => {
    route({ '/api/admin/universes': { universes: [UNIVERSE_A, UNIVERSE_B] } });
    render(<NewWorldPage />);
    const beta = await screen.findByRole('radio', { name: /Beta/ });
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Studio' } });
    expect((screen.getByRole('button', { name: 'Create world' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(beta);
    expect((beta as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Create world' }));
    await waitFor(() => expect(replace).toHaveBeenCalled());
    expect(posted('/api/admin/worlds')).toMatchObject({ universeId: 'ub', slug: 'studio' });
  });

  it('keeps a universe from the address selected, with no picker', async () => {
    search = new URLSearchParams('universeId=ub');
    route({ '/api/admin/universes': { universes: [UNIVERSE_A, UNIVERSE_B] } });
    render(<NewWorldPage />);
    await screen.findByRole('link', { name: 'Beta' });
    expect(screen.queryAllByRole('radio')).toHaveLength(0);
  });

  it('says so when the universe in the address is not yours, instead of loading forever', async () => {
    search = new URLSearchParams('universeId=someone-elses');
    route({ '/api/admin/universes': { universes: [UNIVERSE_A] } });
    render(<NewWorldPage />);
    expect((await screen.findByTestId('universe-not-yours')).textContent).toContain('Choose one of yours');
    expect(screen.queryByText(/Loading universe information/)).toBeNull();
  });

  it('offers a retry when the universe cannot be loaded at all', async () => {
    search = new URLSearchParams('universeId=ua');
    fetchMock.mockImplementation((url: string) =>
      url === '/api/auth/me' ? ok({ user: { id: 'me' } }) : Promise.resolve({ ok: false, status: 403, json: () => Promise.resolve({}) }),
    );
    render(<NewWorldPage />);
    expect(await screen.findByRole('button', { name: /try again/i })).toBeTruthy();
    expect(screen.queryByText(/Loading universe information/)).toBeNull();
    // No half-usable form under the error.
    expect(screen.queryByLabelText(/Name/)).toBeNull();
  });

  it('shows no form when your universes cannot be loaded', async () => {
    fetchMock.mockImplementation((url: string) =>
      url === '/api/auth/me' ? ok({ user: { id: 'me' } }) : Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) }),
    );
    render(<NewWorldPage />);
    expect(await screen.findByRole('button', { name: /try again/i })).toBeTruthy();
    expect(screen.queryByLabelText(/Name/)).toBeNull();
  });
});

describe('New universe on the way to a world', () => {
  async function create() {
    route({});
    render(<NewUniversePage />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/auth/me'));
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Mine' } });
    // The owner comes from /api/auth/me; wait until it's set before submitting.
    await new Promise((resolve) => setTimeout(resolve, 0));
    fireEvent.click(screen.getByRole('button', { name: 'Create universe' }));
    await waitFor(() => expect(replace).toHaveBeenCalled());
  }

  it('continues to the new world in it when asked to', async () => {
    search = new URLSearchParams('next=world');
    await create();
    expect(replace).toHaveBeenCalledWith('/admin/worlds/new?universeId=new-id');
  });

  it('otherwise opens the universe, as before', async () => {
    await create();
    expect(replace).toHaveBeenCalledWith('/admin/universes/new-id');
    expect(posted('/api/admin/universes')).toMatchObject({ name: 'Mine', slug: 'mine', ownerId: 'me' });
  });

  it('has bot chat telemetry on unless it is switched off under Advanced settings', async () => {
    route({});
    render(<NewUniversePage />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/auth/me'));
    expect(screen.queryByRole('switch', { name: 'Brick chat telemetry' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Advanced settings' }));
    const toggle = screen.getByRole('switch', { name: 'Brick chat telemetry' });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Mine' } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    fireEvent.click(screen.getByRole('button', { name: 'Create universe' }));
    await waitFor(() => expect(replace).toHaveBeenCalled());
    expect(posted('/api/admin/universes')).toMatchObject({ name: 'Mine', hideBotConversations: true });
  });

  it('sends it on (not hidden) when nobody touched it', async () => {
    await create();
    expect(posted('/api/admin/universes')).toMatchObject({ hideBotConversations: false });
  });
});

describe('New room without a world in the address', () => {
  const W1 = { id: 'w1', name: 'Office', slug: 'office', universe: { id: 'ua', name: 'Alpha', slug: 'alpha' } };
  const W2 = { id: 'w2', name: 'Park', slug: 'park', universe: { id: 'ub', name: 'Beta', slug: 'beta' } };
  const create = () => fireEvent.click(screen.getByRole('button', { name: 'Create room' }));

  it('with several worlds, asks which one before making anything', async () => {
    route({ '/api/admin/worlds/managed': { worlds: [W1, W2] } });
    render(<NewRoomPage />);
    const where = await screen.findByRole('combobox', { name: 'Where it goes' });
    await screen.findByRole('button', { name: /Lantern Souk line/ });
    create();
    expect(await screen.findByText('Choose the world this room belongs to.')).toBeTruthy();
    expect(posted('/api/admin/rooms')).toBeNull();
    fireEvent.change(where, { target: { value: 'w2' } });
    expect(await screen.findByRole('link', { name: 'Park' })).toBeTruthy();
    create();
    await waitFor(() => expect(posted('/api/admin/rooms')).toMatchObject({ worldId: 'w2' }));
  });

  it('with none, makes a place of their own along with the room, in one tap', async () => {
    route({ '/api/admin/worlds/managed': { worlds: [] } });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url === '/api/admin/worlds/own' ? ok({ world: W1 }) : answer(url, init),
    );
    render(<NewRoomPage />);
    await screen.findByRole('button', { name: /Lantern Souk line/ });
    expect(screen.queryByRole('combobox', { name: 'Where it goes' })).toBeNull();
    create();
    await waitFor(() => expect(posted('/api/admin/rooms')).not.toBeNull());
    expect(posted('/api/admin/rooms')).toMatchObject({
      worldId: 'w1', name: 'Lantern Souk', slug: 'lantern-souk', isPublic: false, templateMapId: SOUK,
    });
  });
});

describe('Public and Featured', () => {
  const hint = (control: HTMLElement) => document.getElementById(control.getAttribute('aria-describedby') ?? '')?.textContent;
  const asSuperAdmin = (children: React.ReactNode) => {
    const bootstrap = {
      version: 1,
      user: { id: 'me', uuid: 'me', name: 'Me', email: null, tags: [], isSuperAdmin: true },
      stats: { universes: 0, worlds: 0, rooms: 0, users: 0 },
    } satisfies AdminBootstrap;
    return <AdminBootstrapProvider value={bootstrap}>{children}</AdminBootstrapProvider>;
  };

  it('say what they do; Featured only for super admins', async () => {
    route({});
    const { unmount } = render(<NewUniversePage />);
    const isPublic = screen.getByRole('switch', { name: 'Public' });
    expect(isPublic.getAttribute('aria-checked')).toBe('true');
    expect(hint(isPublic)).toMatch(/Shown in Space/);
    expect(screen.queryByRole('switch', { name: 'Featured' })).toBeNull();
    unmount();

    render(asSuperAdmin(<NewUniversePage />));
    expect(hint(screen.getByRole('switch', { name: 'Featured' }))).toMatch(/Pinned to the top/);
  });

  it('never send Featured from someone who may not set it, even from an old draft', async () => {
    window.sessionStorage.setItem(
      `${DRAFT_KEY_PREFIX}universe.new`,
      JSON.stringify({ v: FORM_DRAFT_VERSION, name: 'Mine', slug: 'mine', featured: true }),
    );
    route({});
    render(<NewUniversePage />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/auth/me'));
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Mine' } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    fireEvent.click(screen.getByRole('button', { name: 'Create universe' }));
    await waitFor(() => expect(posted('/api/admin/universes')).not.toBeNull());
    expect(posted('/api/admin/universes').featured).toBe(false);
  });
});

describe('New room waits for its world', () => {
  it('shows no map or form while your worlds load, nor after they fail', async () => {
    fetchMock.mockImplementation((url: string) =>
      url === '/api/auth/me' ? ok({ user: { id: 'me' } }) : Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) }),
    );
    render(<NewRoomPage />);
    expect(screen.queryByLabelText('Search maps')).toBeNull();
    expect(await screen.findByRole('button', { name: /try again/i })).toBeTruthy();
    expect(screen.queryByLabelText('Search maps')).toBeNull();
    expect(screen.queryByLabelText('Room name')).toBeNull();
  });

  it('offers a retry when the world in the address cannot be loaded', async () => {
    search = new URLSearchParams('worldId=w1');
    fetchMock.mockImplementation((url: string) =>
      url === '/api/auth/me' ? ok({ user: { id: 'me' } }) : Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) }),
    );
    render(<NewRoomPage />);
    expect(await screen.findByRole('button', { name: /try again/i })).toBeTruthy();
    expect(screen.queryByLabelText('Room name')).toBeNull();
  });
});

describe('New room starts from a map', () => {
  const WORLD = { id: 'w1', name: 'Office', slug: 'office', universe: { id: 'ua', name: 'Alpha', slug: 'alpha' } };
  const who = () => screen.getByRole('combobox', { name: 'Who can enter' }) as HTMLSelectElement;
  const roomName = () => screen.getByLabelText('Room name') as HTMLInputElement;

  it('picks the first map and its name, and starts with members only', async () => {
    search = new URLSearchParams('worldId=w1');
    route({ '/api/admin/worlds/w1': WORLD });
    render(<NewRoomPage />);
    await screen.findByRole('button', { name: /Lantern Souk line/ });
    expect(roomName().value).toBe('Lantern Souk');
    expect(who().value).toBe('members');
    // Another map brings its own name, until one is typed.
    fireEvent.click(screen.getByRole('button', { name: /Tea Garden line/ }));
    expect(roomName().value).toBe('Tea Garden');
    fireEvent.change(roomName(), { target: { value: 'Lounge' } });
    fireEvent.click(screen.getByRole('button', { name: /Lantern Souk line/ }));
    expect(roomName().value).toBe('Lounge');
    fireEvent.click(screen.getByRole('button', { name: 'Create room' }));
    await waitFor(() => expect(posted('/api/admin/rooms')).not.toBeNull());
    expect(posted('/api/admin/rooms')).toMatchObject({ isPublic: false, slug: 'lounge', templateMapId: SOUK });
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin/rooms/new-id'));
  });

  it('takes the next address when the one from the name is taken', async () => {
    search = new URLSearchParams('worldId=w1');
    route({ '/api/admin/worlds/w1': WORLD });
    const answer = fetchMock.getMockImplementation()!;
    const slugs: string[] = [];
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url !== '/api/admin/rooms') return answer(url, init);
      slugs.push(JSON.parse(init!.body as string).slug);
      return slugs.length < 3
        ? Promise.resolve({ ok: false, status: 409, json: () => Promise.resolve({ error: 'Room address already in use.' }) })
        : ok({ id: 'new-id' });
    });
    render(<NewRoomPage />);
    await screen.findByRole('button', { name: /Lantern Souk line/ });
    fireEvent.click(screen.getByRole('button', { name: 'Create room' }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin/rooms/new-id'));
    expect(slugs).toEqual(['lantern-souk', 'lantern-souk-2', 'lantern-souk-3']);
  });

  it('says an address typed by hand is taken, and leaves it as typed', async () => {
    search = new URLSearchParams('worldId=w1');
    route({ '/api/admin/worlds/w1': WORLD });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url === '/api/admin/rooms'
        ? Promise.resolve({ ok: false, status: 409, json: () => Promise.resolve({ error: 'Room address already in use.' }) })
        : answer(url, init),
    );
    render(<NewRoomPage />);
    await screen.findByRole('button', { name: /Lantern Souk line/ });
    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'front' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create room' }));
    expect(await screen.findByText('Room address already in use.')).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/admin/rooms')).toHaveLength(1);
  });

  it('keeps a room public when its maker chose that', async () => {
    search = new URLSearchParams('worldId=w1');
    route({ '/api/admin/worlds/w1': WORLD });
    const { unmount } = render(<NewRoomPage />);
    await screen.findByRole('button', { name: /Lantern Souk line/ });
    fireEvent.change(who(), { target: { value: 'anyone' } });
    await waitFor(() => expect(readDraft<{ isPublic: boolean }>('room.new:w1')?.isPublic).toBe(true));
    unmount();
    render(<NewRoomPage />);
    await waitFor(() => expect(who().value).toBe('anyone'));
  });

  it('asks for a link and a name with your own map', async () => {
    search = new URLSearchParams('worldId=w1');
    route({ '/api/admin/worlds/w1': WORLD });
    render(<NewRoomPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Your own map/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Create room' }));
    expect(await screen.findByText('Paste the link to your map.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Map link'), { target: { value: 'https://maps.example.com/mine.tmj' } });
    fireEvent.change(roomName(), { target: { value: 'Mine' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create room' }));
    await waitFor(() => expect(posted('/api/admin/rooms')).not.toBeNull());
    expect(posted('/api/admin/rooms')).toMatchObject({ mapUrl: 'https://maps.example.com/mine.tmj', slug: 'mine' });
    expect(posted('/api/admin/rooms')).not.toHaveProperty('templateMapId');
  });
});

describe('Creation drafts', () => {
  const WORLD = { id: 'w1', name: 'Office', slug: 'office', universe: { id: 'ua', name: 'Alpha', slug: 'alpha' } };

  it('restore a room’s custom map and a hand-edited address', async () => {
    search = new URLSearchParams('worldId=w1');
    window.sessionStorage.setItem(
      `${DRAFT_KEY_PREFIX}room.new:w1`,
      JSON.stringify({
        v: FORM_DRAFT_VERSION,
        name: 'Lobby',
        slug: 'front-desk',
        description: '',
        mapUrl: 'https://maps.example.com/lobby.tmj',
        isPublic: true,
        addressEdited: true,
        mapMode: 'custom',
        templateMapId: null,
        worldId: '',
      }),
    );
    route({ '/api/admin/worlds/w1': WORLD });
    render(<NewRoomPage />);
    expect(await screen.findByTestId('draft-notice')).toBeTruthy();
    // A draft kept from when rooms started public never held that as a choice.
    await waitFor(() => expect((screen.getByRole('combobox', { name: 'Who can enter' }) as HTMLSelectElement).value).toBe('members'));
    expect((screen.getByLabelText('Map link') as HTMLInputElement).value).toBe('https://maps.example.com/lobby.tmj');
    // The address was edited by hand, so a new name leaves it alone.
    fireEvent.change(screen.getByLabelText('Room name'), { target: { value: 'Main Lobby' } });
    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    expect((screen.getByLabelText('Address') as HTMLInputElement).value).toBe('front-desk');
    await screen.findByText('/@/alpha/office/front-desk');
  });

  it('restore the world picked over the one in the address', async () => {
    search = new URLSearchParams('worldId=w1');
    const world = (id: string, name: string) => ({ id, name, slug: id, universe: { name: 'Alpha', slug: 'alpha' } });
    route({
      '/api/admin/worlds/managed': { worlds: [world('w1', 'First'), world('w2', 'Second')] },
      '/api/admin/worlds/w1': world('w1', 'First'),
    });
    const first = render(<NewRoomPage />);
    const where = () => screen.findByRole('combobox', { name: 'Where it goes' }) as Promise<HTMLSelectElement>;
    const select = await where();
    await waitFor(() => expect(select.value).toBe('w1'));
    fireEvent.change(select, { target: { value: 'w2' } });
    await waitFor(() => expect(JSON.stringify(window.sessionStorage)).toContain('w2'));
    first.unmount();
    render(<NewRoomPage />);
    const again = await where();
    await waitFor(() => expect(again.value).toBe('w2'));
  });

  it('restore a room’s template map', async () => {
    const mapId = '22222222-2222-3333-4444-555555555555';
    search = new URLSearchParams('worldId=w1');
    window.sessionStorage.setItem(
      `${DRAFT_KEY_PREFIX}room.new:w1`,
      JSON.stringify({ v: FORM_DRAFT_VERSION, name: 'Lobby', slug: 'lobby', mapMode: 'template', templateMapId: mapId }),
    );
    route({
      '/api/admin/worlds/w1': WORLD,
      [`/api/admin/templates/maps/${mapId}`]: {
        map: { id: mapId, name: 'Small office', mapUrl: 'https://maps.example.com/small.tmj', template: { name: 'Offices' } },
      },
    });
    render(<NewRoomPage />);
    // A map that is not on the public list is asked for by itself, and stays the picked one.
    expect((await screen.findByRole('button', { name: /^Small office/ })).getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByLabelText('Room name') as HTMLInputElement).value).toBe('Lobby');
    expect(readDraft<{ templateMapId: string }>('room.new:w1')?.templateMapId).toBe(mapId);
  });

  it('remember that a world’s address was edited, and upgrade older drafts safely', async () => {
    search = new URLSearchParams('universeId=ua');
    // A version 1 draft: text only, and an address that isn't the one its name gives.
    window.sessionStorage.setItem(`${DRAFT_KEY_PREFIX}world.new:ua`, JSON.stringify({ name: 'Office', slug: 'hq', description: 'Ours' }));
    route({ '/api/admin/universes': { universes: [UNIVERSE_A] } });
    render(<NewWorldPage />);
    expect(await screen.findByTestId('draft-notice')).toBeTruthy();
    expect((screen.getByLabelText(/Description/) as HTMLTextAreaElement).value).toBe('Ours');
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Office Two' } });
    expect((screen.getByLabelText(/Address/) as HTMLInputElement).value).toBe('hq');
    await waitFor(() => expect(readDraft<{ addressEdited: boolean; v: number }>('world.new:ua')).toMatchObject({ addressEdited: true, v: 2 }));
  });
});

describe('Cancel on a create form', () => {
  const WORLD = { id: 'w1', name: 'Office', slug: 'office', universe: { id: 'ua', name: 'Alpha', slug: 'alpha' } };

  async function typeThenCancel(draftKey: string, more = false) {
    fireEvent.change(await screen.findByLabelText(more ? 'Room name' : /Name/), { target: { value: 'Members only' } });
    await waitFor(() => expect(readDraft<{ name: string }>(draftKey)?.name).toBe('Members only'));
    if (more) fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    fireEvent.click(screen.getByRole('link', { name: more ? 'Cancel this room' : 'Cancel' }));
    expect(readDraft(draftKey)).toBeNull();
  }

  it('throws away a new world’s draft, so the page opens empty next time', async () => {
    search = new URLSearchParams('universeId=ua');
    route({ '/api/admin/universes': { universes: [UNIVERSE_A] } });
    const { unmount } = render(<NewWorldPage />);
    await typeThenCancel('world.new:ua');
    unmount();
    render(<NewWorldPage />);
    await screen.findByLabelText(/Name/);
    expect((screen.getByLabelText(/Name/) as HTMLInputElement).value).toBe('');
    expect(screen.queryByTestId('draft-notice')).toBeNull();
  });

  it('throws away a new universe’s draft', async () => {
    route({});
    render(<NewUniversePage />);
    await typeThenCancel('universe.new');
  });

  it('throws away a new room’s draft', async () => {
    search = new URLSearchParams('worldId=w1');
    route({ '/api/admin/worlds/w1': WORLD });
    render(<NewRoomPage />);
    await screen.findByRole('button', { name: /Lantern Souk line/ });
    await typeThenCancel('room.new:w1', true);
  });

  it('leaving any other way still keeps the draft', async () => {
    search = new URLSearchParams('universeId=ua');
    route({ '/api/admin/universes': { universes: [UNIVERSE_A] } });
    const { unmount } = render(<NewWorldPage />);
    fireEvent.change(await screen.findByLabelText(/Name/), { target: { value: 'Members only' } });
    await waitFor(() => expect(readDraft<{ name: string }>('world.new:ua')?.name).toBe('Members only'));
    unmount();
    expect(readDraft<{ name: string }>('world.new:ua')?.name).toBe('Members only');
  });
});

describe('upgradeFormDraft', () => {
  const EMPTY = { v: FORM_DRAFT_VERSION, name: '', slug: '', addressEdited: false, templateMapId: null as string | null };

  it('keeps an address that follows its name following it', () => {
    expect(upgradeFormDraft({ name: 'Head Office', slug: 'head-office' }, EMPTY)).toMatchObject({ addressEdited: false, v: 2 });
  });

  it('drops fields of the wrong type and ignores what is not a draft', () => {
    expect(upgradeFormDraft({ name: 42, slug: 'x', templateMapId: 'abc', extra: true }, EMPTY)).toEqual({
      v: 2,
      name: '',
      slug: 'x',
      addressEdited: true,
      templateMapId: 'abc',
    });
    expect(upgradeFormDraft('nope', EMPTY)).toBeNull();
    expect(upgradeFormDraft([1], EMPTY)).toBeNull();
  });
});

/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RoomDetailPage } from '@/app/admin/rooms/[id]/detail';
import { authenticatedFetch } from '@/lib/client-auth';

jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: jest.fn() }));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: 'room-1' }),
}));
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => jest.fn() }));
jest.mock('@/app/admin/workadventure-context', () => ({ useWorkAdventure: () => ({ wa: null, isReady: false, navigateToRoom: jest.fn() }) }));
jest.mock('@/app/admin/hooks/use-place-data', () => ({ useHere: () => ({ here: null, known: false, byRoom: new Map() }) }));
jest.mock('@/app/admin/hooks/use-entity-summaries', () => ({
  useEntitySummaries: () => ({ summary: () => undefined }),
}));
jest.mock('@/app/admin/components/recent-visitors', () => () => null);
jest.mock('@/app/admin/components/visitor-people', () => ({ VisitorPeople: () => null }));
jest.mock('@/app/admin/components/room-members', () => () => null);
jest.mock('@/components/templates/TemplateLibrary', () => ({
  TemplateLibrary: ({ onSelectTemplate }: { onSelectTemplate: (slug: string) => void }) =>
    <button onClick={() => onSelectTemplate('office')}>Choose office</button>,
}));
jest.mock('@/components/templates/TemplateDetail', () => ({
  TemplateDetail: ({ onSelectMap }: { onSelectMap: (id: string, url: string) => void }) =>
    <button onClick={() => onSelectMap('map-1', 'https://maps.example.test/new.tmj')}>Reselect lounge</button>,
}));

const json = (body: unknown, ok = true, status = 200) => Promise.resolve({ ok, status, json: () => Promise.resolve(body) });

const room = {
  id: 'room-1',
  slug: 'lounge',
  name: 'Lounge',
  description: 'A place to sit',
  mapUrl: 'https://maps.example.test/lounge.tmj',
  wamUrl: null,
  templateMapId: null,
  templateMap: null,
  isPublic: true,
  canEdit: true,
  manages: true,
  world: { id: 'w1', name: 'Main', slug: 'main', universe: { id: 'u1', name: 'Acme', slug: 'acme' } },
};

describe('room details page save', () => {
  let patches: unknown[];
  /** What each save said the page had loaded (lib/stale-save.ts). */
  let loads: unknown[];
  let loadedRoom: object;
  beforeEach(() => {
    patches = [];
    loads = [];
    loadedRoom = room;
    (authenticatedFetch as jest.Mock).mockReset().mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'PATCH') {
        const { loaded, ...sent } = JSON.parse(init.body ?? '{}');
        patches.push(sent);
        loads.push(loaded);
        return json({ ...room, description: 'New words' });
      }
      if (url === '/api/auth/me') return json({ user: { id: 'me', isSuperAdmin: true } });
      if (url === '/api/admin/rooms/room-1') return json(loadedRoom);
      return json({}, true, 200);
    });
  });

  async function openEditor() {
    render(<RoomDetailPage />);
    return editRoom();
  }

  async function editRoom() {
    const edit = (await screen.findAllByRole('button', { name: /edit/i }))[0];
    fireEvent.click(edit);
    return screen.findByLabelText('Description');
  }

  async function reselectUpdatedTemplate() {
    const template = { name: 'Office', category: { name: 'Work' } };
    const map = { id: 'map-1', name: 'Lounge', template };
    loadedRoom = { ...loadedRoom, templateMapId: map.id, templateMap: map };
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue(await json({ template: { ...template, maps: [map] } }));
    try {
      await openEditor();
      fireEvent.click(screen.getByRole('button', { name: 'Change template' }));
      fireEvent.click(screen.getByText('Choose office'));
      fireEvent.click(screen.getByText('Reselect lounge'));
      await screen.findByText('Selected template map');
    } finally {
      global.fetch = originalFetch;
    }
  }

  it('applies a new URL when the current template is explicitly reselected', async () => {
    await reselectUpdatedTemplate();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches).toEqual([{ templateMapId: 'map-1' }]));
  });

  it('sends a reselected template even when its map looks unchanged, so the saved file is checked', async () => {
    loadedRoom = { ...room, mapUrl: 'https://maps.example.test/new.tmj' };
    const current = loadedRoom;
    await reselectUpdatedTemplate();
    expect(current).not.toBe(loadedRoom);
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches).toEqual([{ templateMapId: 'map-1' }]));
  });

  it('sends a custom map address that was typed again, so the saved file is checked', async () => {
    await openEditor();
    const address = screen.getByDisplayValue(room.mapUrl);
    fireEvent.change(address, { target: { value: room.mapUrl + 'x' } });
    fireEvent.change(address, { target: { value: room.mapUrl } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches).toEqual([{ mapUrl: room.mapUrl, templateMapId: null }]));
  });

  it('discards a cancelled template reselection before the next description edit', async () => {
    await reselectUpdatedTemplate();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const description = await editRoom();
    fireEvent.change(description, { target: { value: 'New words' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ description: 'New words' });
  });

  it('sends only the description when only the description was changed', async () => {
    const description = await openEditor();
    fireEvent.change(description, { target: { value: 'New words' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ description: 'New words' }); // not the name, not the slug, not the map
    expect(loads[0]).toEqual({ slug: 'lounge', isPublic: true, mapUrl: room.mapUrl, templateMapId: null, enterRoleIds: [] });
  });

  it('sends nothing when nothing was changed', async () => {
    await openEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument());
    expect(patches).toEqual([]);
  });

  it('brings the same error into view again on the next press', async () => {
    const scroll = jest.fn();
    Element.prototype.scrollIntoView = scroll;
    // A custom map with no address: the page refuses before it sends anything.
    await openEditor();
    fireEvent.change(screen.getByDisplayValue(room.mapUrl), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Map URL is required when using custom map');
    expect(scroll).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(scroll).toHaveBeenCalledTimes(2));
    expect(patches).toEqual([]);
  });
});

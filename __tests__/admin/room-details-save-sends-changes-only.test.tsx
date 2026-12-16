/** @jest-environment jsdom */
/**
 * Orbit #1109 / #1116: the room details page saves only what the person changed (Opus read of #1116, L2). This renders the
 * real page, so it fails if the page stops using the form-body helper and sends the whole form again.
 */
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
jest.mock('@/components/templates/TemplateLibrary', () => ({ TemplateLibrary: () => null }));
jest.mock('@/components/templates/TemplateDetail', () => ({ TemplateDetail: () => null }));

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
  beforeEach(() => {
    patches = [];
    (authenticatedFetch as jest.Mock).mockReset().mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'PATCH') {
        patches.push(JSON.parse(init.body ?? '{}'));
        return json({ ...room, description: 'New words' });
      }
      if (url === '/api/auth/me') return json({ user: { id: 'me', isSuperAdmin: true } });
      if (url === '/api/admin/rooms/room-1') return json(room);
      return json({}, true, 200);
    });
  });

  async function openEditor() {
    render(<RoomDetailPage />);
    const edit = (await screen.findAllByRole('button', { name: /edit/i }))[0];
    fireEvent.click(edit);
    return screen.findByLabelText('Description');
  }

  it('sends only the description when only the description was changed', async () => {
    const description = await openEditor();
    fireEvent.change(description, { target: { value: 'New words' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ description: 'New words' }); // not the name, not the slug, not the map
  });

  it('sends the name it started from together with a real rename', async () => {
    await openEditor();
    fireEvent.change(screen.getByLabelText(/Slug/), { target: { value: 'lounge-two' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ slug: 'lounge-two', expectedSlug: 'lounge' });
  });

  it('sends nothing when nothing was changed', async () => {
    await openEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument());
    expect(patches).toEqual([]);
  });
});

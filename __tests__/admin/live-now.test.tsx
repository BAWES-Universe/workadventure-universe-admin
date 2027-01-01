/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { LiveNow, LiveNowView, LiveStrip } from '@/app/admin/components/live/live-now';
import { SharingSettings } from '@/app/admin/components/live/sharing-settings';
import { WorkAdventureContext } from '@/app/admin/workadventure-context';
import type { LivePlace, LiveView } from '@/lib/live-presence';

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));

const BAWES = { id: 'un-bawes', name: 'BAWES' };
const FUN = { id: 'un-fun', name: 'Fun Zone' };
const person = (name: string, extra: Partial<LivePlace['people'][number]> = {}) => ({
  uuid: name,
  userId: `u-${name}`,
  name,
  status: 'online' as const,
  woka: [],
  you: false,
  friend: false,
  ...extra,
});
const place = (
  roomId: string,
  name: string,
  universe: { id: string; name: string },
  people: LivePlace['people'],
  extra: Partial<LivePlace> = {},
): LivePlace => ({
  roomId,
  name,
  world: { id: `w-${roomId}`, name: 'HQ' },
  universe,
  playPath: `/@/x/hq/${roomId}`,
  count: people.length,
  guests: 0,
  bots: 0,
  people,
  here: false,
  ...extra,
});

const hall = place('hall', 'Main Hall', BAWES, [person('Me', { you: true }), person('Dana')], { here: true, bots: 2 });
const arcade = place('arcade', 'Arcade', FUN, [person('Omar', { status: 'busy' })]);
const at = (p: LivePlace) => ({ roomId: p.roomId, name: p.name, world: p.world, universe: p.universe, playPath: p.playPath });
const view: LiveView = {
  available: true,
  generatedAt: 1,
  places: [hall, arcade],
  botRooms: [],
  people: [
    { ...person('Dana'), place: at(hall) },
    { ...person('Omar', { status: 'busy' }), place: at(arcade) },
  ],
};

beforeEach(() => fetchMock.mockReset());

describe('Live now', () => {
  it('shows the places with people in them, who is where, and the bots', () => {
    render(<LiveNowView view={view} layout="space" />);
    const cards = screen.getAllByTestId('live-place');
    expect(cards.map((card) => within(card).getByRole('heading').textContent)).toEqual(['Main Hall', 'Arcade']);
    expect(within(cards[0]).getByText('You’re here')).toBeTruthy();
    expect(within(cards[0]).getByText('2 Bricks')).toBeTruthy();
    // People only in the count and the faces: the bots are the chip, not "+2".
    expect(within(cards[0]).getByText('2 here')).toBeTruthy();
    expect(within(cards[0]).queryByText('+2')).toBeNull();
    // You're in the hall: Dana is "Here", Omar is a Go.
    const rows = screen.getAllByTestId('live-person');
    expect(within(rows[0]).getByText('Here')).toBeTruthy();
    expect(within(rows[1]).getByText('Busy')).toBeTruthy();
    expect(within(rows[1]).getByRole('link', { name: 'Go: Arcade' }).getAttribute('href')).toBe('/admin/rooms/arcade');
  });

  it('opens their profile card when a person is tapped, and keeps Go as its own button', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
    render(<LiveNowView view={view} layout="space" />);
    const rows = screen.getAllByTestId('live-person');
    // Go is a separate link, not swallowed by the row.
    expect(within(rows[1]).getByRole('link', { name: 'Go: Arcade' })).toBeTruthy();
    fireEvent.click(within(rows[1]).getByRole('button', { name: /Omar/ }));
    const sheet = await screen.findByTestId('live-person-sheet');
    expect(within(sheet).getByText('Omar')).toBeTruthy();
    expect(within(sheet).getByText('Busy · In Arcade')).toBeTruthy();
    expect(within(sheet).getByRole('link', { name: 'Full profile' }).getAttribute('href')).toBe('/admin/users/u-Omar');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/users/u-Omar'));
  });

  it('keeps an open profile card through a refresh that empties People online, and it stays closed once closed', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
    const { rerender } = render(<LiveNowView view={view} layout="space" />);
    fireEvent.click(within(screen.getAllByTestId('live-person')[1]).getByRole('button', { name: /Omar/ }));
    await screen.findByTestId('live-person-sheet');
    const emptied: LiveView = { available: true, generatedAt: 2, places: [], botRooms: [], people: [] };
    rerender(<LiveNowView view={emptied} layout="space" />);
    expect(screen.queryByTestId('people-online')).toBeNull();
    expect(screen.getByTestId('live-person-sheet')).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('live-person-sheet')).toBeNull());
    rerender(<LiveNowView view={view} layout="space" />);
    expect(screen.queryByTestId('live-person-sheet')).toBeNull();
  });

  it('filters by universe', () => {
    render(<LiveNowView view={view} layout="space" />);
    fireEvent.click(screen.getByRole('button', { name: 'Fun Zone' }));
    expect(screen.getAllByTestId('live-place').map((card) => within(card).getByRole('heading').textContent)).toEqual(['Arcade']);
    expect(screen.getAllByTestId('live-person')).toHaveLength(1);
  });

  describe('Friends chip', () => {
    const dana = person('Dana', { friend: true });
    const lounge = place('lounge', 'Lounge', FUN, [person('Stranger'), dana, person('Omar', { friend: true })], { count: 5, guests: 2 });
    const friendsView: LiveView = {
      available: true,
      generatedAt: 1,
      places: [hall, arcade, lounge],
      botRooms: [],
      people: [
        { ...dana, place: at(lounge) },
        { ...person('Omar', { friend: true }), place: at(lounge) },
        { ...person('Stranger'), place: at(lounge) },
        { ...person('Lena'), place: at(arcade) },
      ],
    };

    it('is a real, pressable chip', () => {
      render(<LiveNowView view={friendsView} layout="space" />);
      const chip = screen.getByRole('button', { name: 'Friends' }) as HTMLButtonElement;
      expect(chip.disabled).toBe(false);
      expect(chip.getAttribute('aria-pressed')).toBe('false');
      fireEvent.click(chip);
      expect(chip.getAttribute('aria-pressed')).toBe('true');
    });

    it('shows only the rooms with friends in them, and only friends under People online', () => {
      render(<LiveNowView view={friendsView} layout="space" />);
      fireEvent.click(screen.getByRole('button', { name: 'Friends' }));
      const cards = screen.getAllByTestId('live-place');
      expect(cards.map((card) => within(card).getByRole('heading').textContent)).toEqual(['Lounge']);
      // Two friends on the card, no "+3" for the stranger and the guests.
      expect(within(cards[0]).queryByText(/^\+\d/)).toBeNull();
      const rows = screen.getAllByTestId('live-person');
      expect(rows.map((row) => within(row).getByText(/^(Dana|Omar|Stranger|Lena)$/).textContent).sort()).toEqual(['Dana', 'Omar']);
    });

    it('says so when none of your friends are in a room you can enter', () => {
      render(<LiveNowView view={view} layout="space" />);
      fireEvent.click(screen.getByRole('button', { name: 'Friends' }));
      expect(screen.queryAllByTestId('live-place')).toHaveLength(0);
      expect(screen.queryByTestId('people-online')).toBeNull();
      expect(screen.getByText(/None of your friends are in a room you can enter/)).toBeTruthy();
      // The chips stay, so you can go back.
      fireEvent.click(screen.getByRole('button', { name: 'Everywhere' }));
      expect(screen.getAllByTestId('live-place')).toHaveLength(2);
    });
  });

  it('starts Orbit home on the universe you are in', () => {
    render(<LiveNowView view={view} layout="home-column" />);
    expect(screen.getByRole('button', { name: 'BAWES' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getAllByTestId('live-place')).toHaveLength(1);
  });

  it('goes straight to the room inside the game', () => {
    const navigateToRoom = jest.fn(() => Promise.resolve());
    render(
      <WorkAdventureContext.Provider value={{ wa: null, isReady: true, isLoading: false, error: null, navigateToRoom }}>
        <LiveNowView view={view} layout="space" />
      </WorkAdventureContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Visit: Arcade' }));
    expect(navigateToRoom).toHaveBeenCalledWith('/@/x/hq/arcade');
  });

  it('opens the room page from the card, including the room you are in, and keeps Visit as its own button', () => {
    render(<LiveNowView view={view} layout="space" />);
    const cards = screen.getAllByTestId('live-place');
    expect(within(cards[0]).getByRole('link', { name: 'Main Hall' }).getAttribute('href')).toBe('/admin/rooms/hall');
    expect(within(cards[1]).getByRole('link', { name: 'Arcade' }).getAttribute('href')).toBe('/admin/rooms/arcade');
    // Visit is a separate link, not swallowed by the card.
    expect(within(cards[1]).getByRole('link', { name: 'Visit: Arcade' })).toBeTruthy();
  });

  it('says so when nobody is around, and stays out of Orbit home', () => {
    const empty: LiveView = { available: true, generatedAt: 1, places: [], botRooms: [], people: [] };
    const { container, unmount } = render(<LiveNowView view={empty} layout="home-inline" />);
    expect(container.textContent).toBe('');
    unmount();
    render(<LiveNowView view={empty} layout="space" />);
    expect(screen.getByText(/Nobody is in a room you can enter right now/)).toBeTruthy();
  });

  it('is left out entirely while the game can’t say', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ available: false }) });
    const { container } = render(<LiveNow layout="space" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/live'));
    expect(container.textContent).toBe('');
  });
});

describe('The Live now strip', () => {
  it('says how many people are live in how many rooms, names the rooms, and opens Live now', () => {
    render(<LiveStrip view={view} />);
    const strip = screen.getByTestId('live-strip');
    expect(strip.getAttribute('href')).toBe('/admin/live');
    // Two people in the hall and one in the arcade; the hall's two bots are named apart.
    expect(within(strip).getByText('3 people live in 2 rooms')).toBeTruthy();
    expect(within(strip).getByText('Main Hall and Arcade · 2 Bricks')).toBeTruthy();
  });

  it('names three rooms and counts the rest past four', () => {
    const many: LiveView = {
      ...view,
      places: ['A', 'B', 'C', 'D', 'E'].map((name) => place(name, `Room ${name}`, BAWES, [person(name)])),
    };
    render(<LiveStrip view={many} />);
    expect(screen.getByText('Room A, Room B, Room C and 2 more')).toBeTruthy();
  });

  it('says it in the singular, and stays out when nobody is around', () => {
    const one: LiveView = { ...view, places: [place('solo', 'Solo', BAWES, [person('Dana')], { bots: 1 })] };
    const { container, unmount } = render(<LiveStrip view={one} />);
    expect(within(container).getByText('1 person live in 1 room')).toBeTruthy();
    expect(within(container).getByText('Solo · 1 Brick')).toBeTruthy();
    unmount();
    const none = render(<LiveStrip view={{ available: true, generatedAt: 1, places: [], botRooms: [], people: [] }} />);
    expect(none.container.textContent).toBe('');
  });
});

describe('Sharing', () => {
  const answer = (preferences: Record<string, unknown>) =>
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve({ ok: true, json: async () => (init?.method === 'PUT' ? {} : { preferences }) }),
    );

  it('starts at Everyone for both lines when nothing was ever chosen', async () => {
    answer({});
    render(<SharingSettings />);
    await waitFor(() => expect(within(screen.getByTestId('share-room')).getByText('Everyone')).toBeTruthy());
    expect(within(screen.getByTestId('share-passport')).getByText('Everyone')).toBeTruthy();
  });

  it('reads the older "hide where I am" switch as No one', async () => {
    answer({ 'people.hideLocation': true });
    render(<SharingSettings />);
    await waitFor(() => expect(within(screen.getByTestId('share-room')).getByText('No one')).toBeTruthy());
  });

  it('saves a new choice the moment it is picked', async () => {
    answer({});
    render(<SharingSettings />);
    const pick = screen.getByTestId('share-room');
    await waitFor(() => expect(pick.hasAttribute('disabled')).toBe(false));
    fireEvent.click(pick);
    fireEvent.click(screen.getByRole('option', { name: 'Friends' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/me/preferences', {
        method: 'PUT',
        body: JSON.stringify({ key: 'people.shareRoom', value: 'friends' }),
      }),
    );
    expect(within(pick).getByText('Friends')).toBeTruthy();
  });

  it('puts the old choice back when saving fails', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(init?.method === 'PUT' ? { ok: false, status: 500, json: async () => ({}) } : { ok: true, json: async () => ({ preferences: {} }) }),
    );
    render(<SharingSettings />);
    const pick = screen.getByTestId('share-passport');
    await waitFor(() => expect(pick.hasAttribute('disabled')).toBe(false));
    fireEvent.click(pick);
    fireEvent.click(screen.getByRole('option', { name: 'No one' }));
    await waitFor(() => expect(screen.getByText(/Couldn’t save that/)).toBeTruthy());
    expect(within(pick).getByText('Everyone')).toBeTruthy();
  });
});

it('tags your own row, so you can see which account you are on', () => {
  const room = place('lobby', 'Lobby', BAWES, [person('Me', { you: true }), person('Sara')], { here: true });
  const at = { roomId: room.roomId, name: room.name, world: room.world, universe: room.universe, playPath: room.playPath };
  render(<LiveNowView view={{ available: true, generatedAt: 1, places: [room], botRooms: [], people: room.people.map((one) => ({ ...one, place: at })) }} layout="space" />);
  const [mine, other] = screen.getAllByTestId('live-person');
  expect(within(mine).getByText('You')).toBeTruthy();
  expect(within(other).queryByText('You')).toBeNull();
});

it('labels only your own row in Arabic and keeps it out of the Friends filter', () => {
  const lang = document.documentElement.lang;
  document.documentElement.lang = 'ar-SA';
  try {
    const room = place('lobby', 'البهو', BAWES, [person('ريم', { you: true }), person('سارة', { friend: true })], { here: true });
    render(<LiveNowView view={{ available: true, generatedAt: 1, places: [room], botRooms: [], people: room.people.map((one) => ({ ...one, place: at(room) })) }} layout="space" />);
    const panel = screen.getByTestId('people-online');
    expect(panel.dir).toBe('rtl');
    const [mine, other] = within(panel).getAllByTestId('live-person');
    expect(within(mine).getByText('أنت')).toBeTruthy();
    expect(within(mine).getByText('هنا')).toBeTruthy();
    expect(within(other).queryByText('أنت')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Friends' }));
    expect(within(panel).queryByText('أنت')).toBeNull();
    expect(within(panel).getByText('سارة')).toBeTruthy();
  } finally {
    document.documentElement.lang = lang;
  }
});

/** @jest-environment jsdom */

import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SharingSettings } from '@/app/admin/components/live/sharing-settings';

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ preferences: {} }) });
});

async function ready() {
  render(<SharingSettings />);
  await waitFor(() => expect((screen.getByTestId('share-room') as HTMLButtonElement).disabled).toBe(false));
}

describe('Sharing dropdowns', () => {
  it('opens a list with the chosen row marked and a check', async () => {
    await ready();
    fireEvent.click(screen.getByTestId('share-room'));
    const options = screen.getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual(['Everyone', 'Friends', 'No one']);
    expect(options[0].getAttribute('aria-selected')).toBe('true');
    expect(options[0].querySelector('svg')).toBeTruthy();
    expect(options[1].querySelector('svg')).toBeNull();
  });

  it('closes when you press anywhere else', async () => {
    await ready();
    fireEvent.click(screen.getByTestId('share-room'));
    expect(screen.getAllByRole('listbox')).toHaveLength(1);
    fireEvent.pointerDown(document.body);
    expect(screen.queryAllByRole('listbox')).toHaveLength(0);
  });

  it('closes on Escape', async () => {
    await ready();
    fireEvent.click(screen.getByTestId('share-passport'));
    expect(screen.getAllByRole('listbox')).toHaveLength(1);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryAllByRole('listbox')).toHaveLength(0);
  });

  it('keeps only one open: opening the other closes the first', async () => {
    await ready();
    fireEvent.click(screen.getByTestId('share-passport'));
    fireEvent.pointerDown(screen.getByTestId('share-room'));
    fireEvent.click(screen.getByTestId('share-room'));
    const lists = screen.getAllByRole('listbox');
    expect(lists).toHaveLength(1);
    expect(lists[0].getAttribute('aria-label')).toBe('Share which room I’m in with');
  });

  it('picking an answer closes the list and saves it', async () => {
    await ready();
    fireEvent.click(screen.getByTestId('share-room'));
    fireEvent.click(screen.getByRole('option', { name: 'Friends' }));
    expect(screen.queryAllByRole('listbox')).toHaveLength(0);
    await waitFor(() => expect(fetchMock.mock.calls.some(([path, init]) => path === '/api/me/preferences' && init?.method === 'PUT' && String(init.body).includes('friends'))).toBe(true));
    expect(screen.getByTestId('share-room').textContent).toContain('Friends');
  });

  it('keys: arrows move, Enter picks, Tab leaves', async () => {
    await ready();
    fireEvent.click(screen.getByTestId('share-room'));
    const options = screen.getAllByRole('option');
    expect(document.activeElement).toBe(options[0]);
    fireEvent.keyDown(options[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(options[1]);
    fireEvent.keyDown(options[1], { key: 'Tab' });
    expect(screen.queryAllByRole('listbox')).toHaveLength(0);
  });
});

describe('Show my name on pages I share', () => {
  const answer = (preferences: Record<string, unknown>, shownName: string | null = 'Sara', put = true) =>
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      Promise.resolve(
        init?.method === 'PUT'
          ? { ok: put, status: put ? 200 : 500, json: async () => ({}) }
          : { ok: true, json: async () => ({ preferences, ...(url.includes('?key=') ? { shownName } : {}) }) },
      ),
    );
  const theSwitch = () => screen.getByRole('switch', { name: 'Show my name on pages I share' }) as HTMLButtonElement;

  it('is on when nothing was ever chosen, and quotes the line with your name', async () => {
    answer({});
    await ready();
    expect(theSwitch().getAttribute('aria-checked')).toBe('true');
    await waitFor(() => expect(document.getElementById('share-name-hint')?.textContent).toBe('“By Sara with Brick”. Off: “By Brick”. For all your pages, old and new.'));
  });

  it('quotes no name when you have none that may show', async () => {
    answer({}, null);
    await ready();
    expect(document.getElementById('share-name-hint')?.textContent).toBe('“By Brick”. For all your pages, old and new.');
  });

  it('turns off at a tap and saves exactly false', async () => {
    answer({});
    await ready();
    fireEvent.click(theSwitch());
    expect(theSwitch().getAttribute('aria-checked')).toBe('false');
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/me/preferences', { method: 'PUT', body: JSON.stringify({ key: 'sharing.nameOnPages', value: false }) }),
    );
  });

  it('shows a choice made before, and turns on again', async () => {
    answer({ 'sharing.nameOnPages': false });
    await ready();
    expect(theSwitch().getAttribute('aria-checked')).toBe('false');
    fireEvent.click(theSwitch());
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/me/preferences', { method: 'PUT', body: JSON.stringify({ key: 'sharing.nameOnPages', value: true }) }),
    );
  });

  it('goes back when saving fails', async () => {
    answer({}, 'Sara', false);
    await ready();
    fireEvent.click(theSwitch());
    await waitFor(() => expect(screen.getByText(/Couldn’t save that/)).toBeTruthy());
    expect(theSwitch().getAttribute('aria-checked')).toBe('true');
  });

  const puts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([, init]) => (JSON.parse(String(init.body)) as { value: unknown }).value);

  it('can be tried again after a failed save', async () => {
    answer({}, 'Sara', false);
    await ready();
    fireEvent.click(theSwitch());
    await waitFor(() => expect(screen.getByText(/Couldn’t save that/)).toBeTruthy());
    expect(theSwitch().disabled).toBe(false);
    answer({});
    fireEvent.click(theSwitch());
    await waitFor(() => expect(puts()).toEqual([false, false]));
    expect(theSwitch().getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByText(/Couldn’t save that/)).toBeNull();
  });

  it('sends one save at a time, so an older one can never land last', async () => {
    let land: () => void = () => {};
    answer({});
    await ready();
    fetchMock.mockImplementation(() => new Promise((resolve) => {
      land = () => resolve({ ok: true, status: 200, json: async () => ({}) });
    }));
    fireEvent.click(theSwitch());
    fireEvent.click(theSwitch());
    expect(puts()).toEqual([false]);
    // What the switch reads is what is being saved, and it says so
    expect(theSwitch().getAttribute('aria-checked')).toBe('false');
    expect(theSwitch().getAttribute('aria-busy')).toBe('true');
    expect(theSwitch().getAttribute('aria-disabled')).toBe('true');
    await act(async () => land());
    expect(theSwitch().hasAttribute('aria-busy')).toBe(false);
    expect(theSwitch().hasAttribute('aria-disabled')).toBe(false);
    fireEvent.click(theSwitch());
    expect(puts()).toEqual([false, true]);
    await act(async () => land());
    expect(theSwitch().getAttribute('aria-checked')).toBe('true');
  });

  it('keeps the other choices usable while one is being saved, and frees it when the save fails', async () => {
    const answers: ((ok: boolean) => void)[] = [];
    answer({});
    await ready();
    fetchMock.mockImplementation(() => new Promise((resolve) => {
      answers.push((ok) => resolve({ ok, status: ok ? 200 : 500, json: async () => ({}) }));
    }));
    const room = () => screen.getByTestId('share-room') as HTMLButtonElement;
    fireEvent.click(room());
    fireEvent.click(screen.getByRole('option', { name: 'Friends' }));
    expect(room().getAttribute('aria-busy')).toBe('true');
    // Its own list stays shut meanwhile
    fireEvent.click(room());
    expect(screen.queryAllByRole('listbox')).toHaveLength(0);
    expect(theSwitch().hasAttribute('aria-busy')).toBe(false);
    fireEvent.click(theSwitch());
    expect(puts()).toEqual(['friends', false]);
    await act(async () => answers[0](false));
    expect(room().hasAttribute('aria-busy')).toBe(false);
    expect(room().textContent).toContain('Everyone');
    expect(theSwitch().getAttribute('aria-busy')).toBe('true');
    await act(async () => answers[1](true));
    expect(theSwitch().hasAttribute('aria-busy')).toBe(false);
    expect(theSwitch().getAttribute('aria-checked')).toBe('false');
  });

  it('says it is saving, and says a failure beside its own choice until that choice is tried again', async () => {
    const answers: ((ok: boolean) => void)[] = [];
    answer({});
    await ready();
    fetchMock.mockImplementation(() => new Promise((resolve) => {
      answers.push((ok) => resolve({ ok, status: ok ? 200 : 500, json: async () => ({}) }));
    }));
    const state = (id: string) => screen.getByTestId(`${id}-state`).textContent;
    theSwitch().focus();
    fireEvent.click(theSwitch());
    expect(state('share-name')).toBe('Saving…');
    expect(state('share-room')).toBe('');
    // The keyboard stays on the control being saved
    expect(document.activeElement).toBe(theSwitch());
    await act(async () => answers[0](false));
    expect(state('share-name')).toBe('Couldn’t save that. Try again.');
    // Another choice saved meanwhile leaves that message where it is
    fireEvent.click(screen.getByTestId('share-room'));
    fireEvent.click(screen.getByRole('option', { name: 'Friends' }));
    await act(async () => answers[1](true));
    expect(state('share-name')).toBe('Couldn’t save that. Try again.');
    expect(state('share-room')).toBe('');
    fireEvent.click(theSwitch());
    expect(state('share-name')).toBe('Saving…');
    await act(async () => answers[2](true));
    expect(state('share-name')).toBe('');
    expect(theSwitch().getAttribute('aria-checked')).toBe('false');
    expect(screen.getByTestId('share-room').textContent).toContain('Friends');
  });
});

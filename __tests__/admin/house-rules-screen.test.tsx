/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HouseRulesScreen, useMaySetHouseRules } from '@/app/admin/components/house-rules';
import { authenticatedFetch } from '@/lib/client-auth';

jest.mock('next/navigation', () => ({ useParams: () => ({ id: 'library' }), useRouter: () => ({ replace: jest.fn() }) }));
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: jest.fn() }));

const fetched = authenticatedFetch as jest.Mock;
const json = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body });

const answer = (rules: object, universe: object = {}, world: object = {}) => ({
  name: 'Library',
  rules,
  above: [
    { level: 'universe', id: 'u', name: 'BAWES Universe', rules: universe },
    { level: 'world', id: 'w', name: 'BAWES World', rules: world },
  ],
});

const group = (title: string) => within(screen.getByRole('group', { name: title }));
const radio = (title: string, label: string) => group(title).getByRole('radio', { name: new RegExp(`^${label}`) }) as HTMLInputElement;
const sent = () => fetched.mock.calls.filter(([, options]) => options?.method === 'PATCH').map(([, options]) => JSON.parse(options.body));

async function show(body: ReturnType<typeof answer>) {
  fetched.mockResolvedValue(json(body));
  render(<HouseRulesScreen level="room" />);
  await screen.findByRole('group', { name: 'Invites' });
}

beforeEach(() => fetched.mockReset());

describe('the House rules screen', () => {
  it('is drawn as pictured: what the world already holds back cannot be loosened here', async () => {
    await show(answer({ rings: 'off', hideRoomName: true }, {}, { friendRequests: 'members' }));
    expect(screen.getByText('For everyone inside the Library')).toBeTruthy();
    expect(screen.queryByText(/rings?\b/i)).toBeNull();
    expect(radio('Invites', 'No invites here').checked).toBe(true);
    expect(radio('Friend requests', 'Each person decides').disabled).toBe(true);
    expect(group('Friend requests').getByText('Off: BAWES World is stricter')).toBeTruthy();
    expect(radio('Friend requests', 'Members only').checked).toBe(true);
    expect(group('Friend requests').getByText('Set by BAWES World')).toBeTruthy();
    expect(screen.getByText('Friends see “BAWES World”, not “Library”')).toBeTruthy();
  });

  it('saves only what was changed', async () => {
    await show(answer({ friendRequests: 'members' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(sent()).toEqual([]);
    fireEvent.click(radio('Invites', 'Members only'));
    fireEvent.click(radio('Friend requests', 'Each person decides'));
    fireEvent.click(screen.getByRole('switch', { name: 'Hide people from name search' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Saved');
    expect(sent()).toEqual([{ rings: 'members', friendRequests: null, findByName: 'off' }]);
  });

  it('takes no change while a save is out, so its late answer replaces nothing', async () => {
    await show(answer({}));
    fireEvent.click(radio('Invites', 'Members only'));
    let arrive!: (value: unknown) => void;
    fetched.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    const request = radio('Friend requests', 'Members only');
    const search = screen.getByRole('switch', { name: 'Hide people from name search' }) as HTMLButtonElement;
    expect(request.disabled).toBe(true);
    expect(search.disabled).toBe(true);
    fireEvent.click(request);
    fireEvent.click(search);
    expect(request.checked).toBe(false);
    arrive(json(answer({ rings: 'members' })));
    await screen.findByText('Saved');
    expect(radio('Friend requests', 'Members only').disabled).toBe(false);
  });

  it('locks what a level above turns off, and says which', async () => {
    await show(answer({}, { rings: 'off', findByName: 'off' }));
    expect(radio('Invites', 'Members only').disabled).toBe(true);
    expect(radio('Invites', 'No invites here').checked).toBe(true);
    expect(group('Invites').getByText('Set by BAWES Universe')).toBeTruthy();
    const search = screen.getByRole('switch', { name: 'Hide people from name search' }) as HTMLButtonElement;
    expect(search.getAttribute('aria-checked')).toBe('true');
    expect(search.disabled).toBe(true);
  });

  it('lets a room narrow the universe’s members to its world’s, and go back', async () => {
    await show(answer({}, { rings: 'members' }));
    expect(radio('Invites', 'Members only').checked).toBe(true);
    fireEvent.click(radio('Invites', 'Members only'));
    expect(group('Invites').getByText('Only members of BAWES World can invite people here')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(sent()).toEqual([{ rings: 'members' }]));
  });

  it('does not clear this place’s own rule when the marked choice is tapped', async () => {
    await show(answer({ rings: 'off' }, {}, { rings: 'off' }));
    fireEvent.click(radio('Invites', 'No invites here'));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(sent()).toEqual([]);
  });

  it('has Arabic, right to left, for an Arabic browser', async () => {
    const language = jest.spyOn(navigator, 'language', 'get').mockReturnValue('ar-KW');
    fetched.mockResolvedValue(json(answer({})));
    const { container } = render(<HouseRulesScreen level="room" />);
    await screen.findByRole('group', { name: 'الدعوات' });
    expect(container.querySelector('section')?.getAttribute('dir')).toBe('rtl');
    language.mockRestore();
  });
});

describe('the House rules button', () => {
  function Probe() {
    return <span>{useMaySetHouseRules('world', 'w') ? 'shown' : 'hidden'}</span>;
  }

  it.each([
    [200, 'shown'],
    [403, 'hidden'],
    [404, 'hidden'],
  ])('follows whether Orbit gives the rules (%i)', async (status, word) => {
    fetched.mockResolvedValue(json({}, status));
    render(<Probe />);
    await waitFor(() => expect(fetched).toHaveBeenCalledWith('/api/admin/worlds/w/house-rules'));
    await screen.findByText(word);
  });
});

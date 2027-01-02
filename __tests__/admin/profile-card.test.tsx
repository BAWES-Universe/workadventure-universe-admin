/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ProfileCard, preloadWoka, profileLinkError } from '@/app/admin/components/profile-card';
import { AdminBootstrapProvider } from '@/app/admin/admin-bootstrap-context';

const fetchMock = jest.fn();
const announceProfileName = jest.fn((name: string) => Boolean(name));
jest.mock('@/app/admin/components/orbit-bridge', () => ({
  announceProfileName: (name: string) => announceProfileName(name),
  gameMaxNameLength: () => 10,
  useLinksOpeningInGame: () => new Set(),
  openLinkInGame: () => false,
}));
jest.mock('@/lib/client-auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));

const json = (body: unknown, ok = true) => Promise.resolve({ ok, json: () => Promise.resolve(body) });
const me = { name: 'Khalid Alsayed' };

beforeEach(() => {
  fetchMock.mockReset();
  announceProfileName.mockClear();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('Your profile on You', () => {
  it('invites someone with an empty profile to set it up, and says who sees it', async () => {
    fetchMock.mockImplementation(() => json({ bio: null, links: [] }));
    render(<ProfileCard user={me} />);
    expect(await screen.findByTestId('profile-empty')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Khalid Alsayed');
    // Nothing private in the card that says what people see.
    expect(screen.getByTestId('profile-card').textContent).not.toContain('@');
    expect(screen.getByText(/what people see when they click you, and on your page/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /set up your profile/i }));
    expect(screen.getByRole('button', { name: /save profile/i })).toBeTruthy();
  });

  it('shows the profile as others see it, and saves edits in place', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === 'PATCH' ? json({}) : json({ name: 'Khalid Alsayed', bio: 'Builds universes.', links: [{ label: 'Site', url: 'https://bawes.net' }] }),
    );
    render(<ProfileCard user={me} />);
    expect(await screen.findByText('Builds universes.')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Site/ }).getAttribute('href')).toBe('https://bawes.net');

    fireEvent.click(screen.getByRole('button', { name: /edit profile/i }));
    fireEvent.change(screen.getByPlaceholderText(/what you do/i), { target: { value: 'Builds worlds.' } });
    fireEvent.click(screen.getByRole('button', { name: /save profile/i }));

    expect(await screen.findByText('Builds worlds.')).toBeTruthy();
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(put[1].body)).toEqual({ bio: 'Builds worlds.', loaded: { bio: 'Builds universes.' } });
    expect(screen.getByText(/Saved\. This is what people see now\./)).toBeTruthy();
    // The name didn't change, so the game isn't told anything.
    expect(announceProfileName).not.toHaveBeenCalled();
  });

  it('renames you, tells the game, and keeps to the game’s name length', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === 'PATCH' ? json({}) : json({ name: 'Khalid Alsayed', bio: 'Hi', links: [] }),
    );
    render(<ProfileCard user={me} />);
    fireEvent.click(await screen.findByRole('button', { name: /edit profile/i }));
    const name = screen.getByPlaceholderText('What people call you');
    fireEvent.change(name, { target: { value: 'A name far too long' } });
    fireEvent.click(screen.getByRole('button', { name: /save profile/i }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/up to 10 characters/);

    fireEvent.change(name, { target: { value: ' Khalid A ' } });
    fireEvent.click(screen.getByRole('button', { name: /save profile/i }));
    expect(await screen.findByText(/Close Orbit and everyone in the room sees your new name/)).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Khalid A');
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(put[1].body).name).toBe('Khalid A');
    expect(announceProfileName).toHaveBeenCalledWith('Khalid A');
  });

  it('changes the page address with the rest, and says beside it why one can’t be had', async () => {
    let answer: unknown = { error: 'handle_taken', field: 'address' };
    let ok = false;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === 'PATCH' ? json(answer, ok) : json({ name: 'Sara', bio: 'Games', links: [], address: 'sara' }),
    );
    render(<ProfileCard user={me} />);
    fireEvent.click(await screen.findByRole('button', { name: /edit profile/i }));
    expect(screen.getByText('People see this when they click you, and on your page.')).toBeTruthy();
    const address = screen.getByRole('textbox', { name: 'Page address' }) as HTMLInputElement;
    expect(address.value).toBe('sara');
    const save = () => fireEvent.click(screen.getByRole('button', { name: /save profile/i }));
    const sent = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(init.body));

    fireEvent.change(address, { target: { value: 'sara--studio' } });
    save();
    expect((await screen.findByRole('alert')).textContent).toMatch(/single hyphens/);
    expect(sent()).toEqual([]);

    fireEvent.change(address, { target: { value: 'Studio' } });
    save();
    expect((await screen.findByRole('alert')).textContent).toBe('That address is taken. Try another.');
    expect(sent()[0]).toEqual({ address: 'studio', loaded: { address: 'sara' } });
    expect(address.getAttribute('aria-invalid')).toBe('true');

    answer = { error: 'Invalid request data', details: [{ path: ['address'] }] };
    fireEvent.change(address, { target: { value: 'admin' } });
    save();
    expect((await screen.findByRole('alert')).textContent).toBe('That address isn’t available. Try another.');

    answer = {};
    ok = true;
    fireEvent.change(address, { target: { value: 'sara-studio' } });
    save();
    expect(await screen.findByText(/Saved\. This is what people see now\./)).toBeTruthy();
    // Once saved it is the one you have: the next save doesn't send it again
    fireEvent.click(screen.getByRole('button', { name: /edit profile/i }));
    expect((screen.getByRole('textbox', { name: 'Page address' }) as HTMLInputElement).value).toBe('sara-studio');
    save();
    await waitFor(() => expect(sent()).toHaveLength(4));
    expect(sent()[3]).toEqual({ loaded: {} });
  });

  it('says which name your page still shows until you save', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === 'PATCH' ? json({}) : json({ name: 'Sara', bio: 'Games', links: [], address: 'sara', pageName: 'Nightowl' }),
    );
    render(<ProfileCard user={me} />);
    fireEvent.click(await screen.findByRole('button', { name: /edit profile/i }));
    const name = screen.getByPlaceholderText('What people call you');
    expect(document.getElementById(name.getAttribute('aria-describedby')!)!.textContent).toBe(
      'Your page still says Nightowl. Saving shows this name there too.',
    );
    fireEvent.click(screen.getByRole('button', { name: /save profile/i }));
    await screen.findByText(/Saved\. This is what people see now\./);
    fireEvent.click(screen.getByRole('button', { name: /edit profile/i }));
    expect(screen.queryByText(/Your page still says/)).toBeNull();
  });

  it('opens ready to edit when asked, and catches a bad link before saving', async () => {
    fetchMock.mockImplementation(() => json({ bio: null, links: [] }));
    render(<ProfileCard user={me} startEditing />);
    fireEvent.click(await screen.findByRole('button', { name: /add a link/i }));
    fireEvent.change(screen.getByLabelText('Link 1 label'), { target: { value: 'Me' } });
    fireEvent.change(screen.getByLabelText('Link 1 address'), { target: { value: 'javascript:alert(1)' } });
    fireEvent.click(screen.getByRole('button', { name: /save profile/i }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/isn’t a web address/);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
  });

  it('says so when the profile cannot load, and retries', async () => {
    fetchMock.mockImplementationOnce(() => json({}, false)).mockImplementation(() => json({ bio: 'Hi', links: [] }));
    render(<ProfileCard user={me} />);
    fireEvent.click(await screen.findByRole('button', { name: /try again/i }));
    await waitFor(() => expect(screen.getByText('Hi')).toBeTruthy());
  });

  it('accepts only labelled web links', () => {
    expect(profileLinkError({ label: 'Site', url: 'https://bawes.net' })).toBeNull();
    expect(profileLinkError({ label: '', url: 'https://bawes.net' })).toMatch(/label/);
    expect(profileLinkError({ label: 'x', url: 'ftp://bawes.net' })).toMatch(/web address/);
  });

  it('opens editing when asked while already open (a first-steps link on You), focused on the name', async () => {
    fetchMock.mockImplementation(() => json({ name: 'Khalid Alsayed', bio: 'Hi', links: [] }));
    const view = render(<ProfileCard user={me} />);
    await screen.findByText('Hi');
    expect(screen.queryByPlaceholderText('What people call you')).toBeNull();
    view.rerender(<ProfileCard user={me} startEditing />);
    const name = await screen.findByPlaceholderText('What people call you');
    expect(document.activeElement).toBe(name);
  });
});

describe('Your Woka on the profile card', () => {
  const layers = ['https://play.example.test/woka/body.png', 'https://play.example.test/woka/hat.png'];
  const shell = (woka: string[] | undefined) => ({
    version: 1 as const,
    user: { id: 'u1', uuid: 'uuid-1', name: 'Khalid Alsayed', email: null, tags: [], isSuperAdmin: false },
    stats: { universes: 0, worlds: 0, rooms: 0, users: 0 },
    woka,
  });

  it('draws the Woka the shell already knows on the first paint, never the letter', () => {
    // The profile has not answered yet.
    fetchMock.mockImplementation(() => new Promise(() => undefined));
    render(
      <AdminBootstrapProvider value={shell(layers)}>
        <ProfileCard user={me} />
      </AdminBootstrapProvider>,
    );
    const avatar = screen.getByTestId('woka-avatar');
    expect(avatar.querySelectorAll('[style*="background-image"]')).toHaveLength(2);
    expect(avatar.textContent).toBe('');
  });

  it('shows an empty frame, not the first letter, while an unknown Woka is still loading', async () => {
    let answer: (value: unknown) => void = () => undefined;
    fetchMock.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    render(<ProfileCard user={me} />);
    expect(screen.getByTestId('woka-avatar').textContent).toBe('');
    answer({ ok: true, json: () => Promise.resolve({ bio: null, links: [], woka: layers }) });
    await waitFor(() => expect(screen.getByTestId('woka-avatar').querySelectorAll('[style*="background-image"]')).toHaveLength(2));
  });

  it('keeps the first letter for someone who really has no Woka', async () => {
    fetchMock.mockImplementation(() => json({ bio: null, links: [], woka: [] }));
    render(<ProfileCard user={me} />);
    await screen.findByTestId('profile-empty');
    expect(screen.getByTestId('woka-avatar').textContent).toBe('K');
  });

  it('does not load a picture again once it has loaded this visit', async () => {
    const created: string[] = [];
    const RealImage = window.Image;
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(url: string) {
        created.push(url);
        queueMicrotask(() => this.onload?.());
      }
    }
    (window as unknown as { Image: unknown }).Image = FakeImage;
    try {
      preloadWoka(['https://play.example.test/woka/once.png']);
      await Promise.resolve();
      preloadWoka(['https://play.example.test/woka/once.png']);
      expect(created).toEqual(['https://play.example.test/woka/once.png']);
    } finally {
      (window as unknown as { Image: unknown }).Image = RealImage;
    }
  });

  it('reads and refuses in Arabic for someone whose browser is Arabic', async () => {
    const language = jest.spyOn(window.navigator, 'language', 'get').mockReturnValue('ar-KW');
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === 'PATCH' ? json({ error: 'Internal server error' }, false) : json({ name: 'Sara', bio: 'أصنع ألعابًا', links: [] }),
    );
    render(<ProfileCard user={me} />);
    fireEvent.click(await screen.findByRole('button', { name: 'تعديل الملف' }));
    expect(screen.getByText('نبذة عنك').closest('[dir="rtl"]')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'حفظ الملف' }));
    // Never the server's English words
    expect((await screen.findByRole('alert')).textContent).toBe('تعذّر حفظ ملفك. حاول مرة أخرى.');
    language.mockRestore();
  });

  it('after a refused save, reloads: typed fields nobody else changed stay, the rest read as the profile does now', async () => {
    const opened = { name: 'Rana', bio: 'Old bio', links: [{ label: 'Old link', url: 'https://example.invalid/old' }], address: 'rana' };
    const newer = { ...opened, bio: 'Latest public bio', links: [] };
    let reads = 0;
    const sent: unknown[] = [];
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method !== 'PATCH') return json(reads++ ? newer : opened);
      sent.push(JSON.parse(init.body as string));
      return sent.length === 1 ? json({ error: 'Your profile changed', code: 'profile_changed' }, false) : json({ ...newer, address: 'rana-new' });
    });
    render(<ProfileCard user={me} />);
    fireEvent.click(await screen.findByRole('button', { name: /edit profile/i }));
    fireEvent.change(screen.getByDisplayValue('rana'), { target: { value: 'rana-new' } });
    fireEvent.change(screen.getByDisplayValue('Old bio'), { target: { value: 'My older edit' } });
    fireEvent.click(screen.getByRole('button', { name: /save profile/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull());
    expect(screen.getByDisplayValue('Latest public bio')).toBeTruthy();
    expect(screen.queryByDisplayValue('Old link')).toBeNull();
    expect(screen.getByDisplayValue('rana-new')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /save profile/i }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({ address: 'rana-new', loaded: { address: 'rana' } });
    expect(await screen.findByText('Latest public bio')).toBeTruthy();
  });

  it.each([
    ['a draft that says what it was typed over, on what has not changed since', { base: 'Old bio' }, 'Typed words'],
    ['nothing of a draft whose words have changed elsewhere since', { base: 'Older still' }, null],
    ['nothing of a draft from before drafts said what they were typed over', {}, null],
  ])('restores %s', async (_, draft: { base?: string }, restored) => {
    const kept = { name: 'Rana', bio: 'Typed words', links: [], address: '' };
    window.sessionStorage.setItem('orbit.draft.visit-card-v2', JSON.stringify(draft.base ? { ...kept, base: { ...kept, bio: draft.base } } : kept));
    fetchMock.mockImplementation(() => json({ name: 'Rana', bio: 'Old bio', links: [] }));
    render(<ProfileCard user={me} />);
    if (restored) expect(await screen.findByDisplayValue(restored)).toBeTruthy();
    else {
      expect(await screen.findByText('Old bio')).toBeTruthy();
      expect(screen.queryByDisplayValue('Typed words')).toBeNull();
    }
  });

  // The card of the Orbit before reads `visit-card` and puts the whole draft back
  it('keeps nothing where the older card would read it', async () => {
    const older = { name: 'Rana', bio: 'Old bio', links: [{ label: 'Old link', url: 'https://example.invalid/old' }] };
    window.sessionStorage.setItem('orbit.draft.visit-card', JSON.stringify(older));
    fetchMock.mockImplementation(() => json({ name: 'Rana', bio: 'Old bio', links: [], address: 'rana' }));
    render(<ProfileCard user={me} />);
    fireEvent.click(await screen.findByRole('button', { name: /edit profile/i }));
    expect(window.sessionStorage.getItem('orbit.draft.visit-card')).toBeNull();
    fireEvent.change(screen.getByDisplayValue('rana'), { target: { value: 'wanted-new' } });
    await waitFor(() => expect(window.sessionStorage.getItem('orbit.draft.visit-card-v2')).toContain('wanted-new'));
    expect(window.sessionStorage.getItem('orbit.draft.visit-card')).toBeNull();
  });
});

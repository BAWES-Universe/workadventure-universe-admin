/** @jest-environment jsdom */

import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { UniverseEmojiPage, UniverseEmojiRow } from '@/app/admin/components/universe-emoji';

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }), useParams: () => ({ id: 'u1' }) }));
const addToast = jest.fn();
jest.mock('@/components/ui/toast', () => ({ useToast: () => ({ addToast }) }));
const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

const json = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as Response);

const emoji = (name: string, canRemove: boolean, animated = false) => ({ id: name, name, url: `https://files/${name}.webp`, animated, addedByName: 'Noor', canRemove });
const list = (over: Record<string, unknown> = {}) => ({
  emojis: [emoji('karak', true), emoji('party_tea', false, true)],
  canAdd: true,
  canSetLimits: false,
  universeName: 'Tea House',
  limits: { maxDimension: 128, maxKilobytes: 256, maxStill: 50, maxAnimated: 50 },
  ...over,
});

beforeAll(() => {
  URL.createObjectURL = () => 'blob:picture';
  URL.revokeObjectURL = () => undefined;
});
beforeEach(() => {
  fetchMock.mockReset();
  addToast.mockReset();
});
afterEach(cleanup);

describe("a universe's emoji screen", () => {
  it('counts still and moving ones, and offers removing only where allowed', async () => {
    fetchMock.mockImplementation(() => json(list()));
    render(<UniverseEmojiPage />);

    expect(await screen.findByText('1 of 50 still, 1 of 50 moving')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove :karak:' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove :party_tea:' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Limits' })).toBeNull();
  });

  it('shows someone who cannot add no way to add', async () => {
    fetchMock.mockImplementation(() => json(list({ canAdd: false, emojis: [] })));
    render(<UniverseEmojiPage />);

    expect((await screen.findByTestId('no-emojis')).textContent).toBe('No emojis yet.');
    expect(screen.queryByRole('button', { name: 'Add emoji' })).toBeNull();
  });

  it('sends the picture and the name, and shows what the server says is wrong', async () => {
    fetchMock.mockImplementation((_path: string, init?: RequestInit) =>
      init?.method === 'POST' ? json({ error: 'name_taken', message: ':coffee: is taken.' }, 409) : json(list()),
    );
    render(<UniverseEmojiPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add emoji' }));
    const sheet = await screen.findByRole('dialog');
    const picture = new File(['x'], 'Coffee.png', { type: 'image/png' });
    fireEvent.change(within(sheet).getByTestId('emoji-picture'), { target: { files: [picture] } });

    // The name starts from the file's own
    expect((within(sheet).getByLabelText('Name') as HTMLInputElement).value).toBe('coffee');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add emoji' }));

    expect((await within(sheet).findByRole('alert')).textContent).toBe(':coffee: is taken.');
    const [path, init] = fetchMock.mock.calls.find(([, options]) => options?.method === 'POST')!;
    expect(path).toBe('/api/admin/universes/u1/emojis');
    expect((init.body as FormData).get('name')).toBe('coffee');
    expect((init.body as FormData).get('picture')).toBe(picture);
  });

  it.each([
    ['an admin', [true, true], 'Remove one to make room.'],
    ['a member who added one', [true, false], 'Remove one of yours, or ask an admin to make room.'],
    ['a member who added none', [false, false], 'Ask an admin to make room.'],
  ])('says there is no room, and does not let %s press Add', async (_who, removable, toDo) => {
    const full = { emojis: [emoji('karak', removable[0]), emoji('party_tea', removable[1], true)], limits: { maxDimension: 128, maxKilobytes: 256, maxStill: 1, maxAnimated: 1 } };
    fetchMock.mockImplementation(() => json(list(full)));
    render(<UniverseEmojiPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add emoji' }));
    const sheet = await screen.findByRole('dialog');
    fireEvent.change(within(sheet).getByTestId('emoji-picture'), { target: { files: [new File(['x'], 'Coffee.png', { type: 'image/png' })] } });

    expect(within(sheet).getByRole('alert').textContent).toBe(`This universe has all the emojis it can hold. ${toDo}`);
    expect((within(sheet).getByRole('button', { name: 'Add emoji' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('dims Add once the server finds no room for this picture’s kind, until another is chosen', async () => {
    const message = 'This universe has all the moving emojis it can hold. Ask an admin to make room.';
    fetchMock.mockImplementation((_path: string, init?: RequestInit) => (init?.method === 'POST' ? json({ error: 'full', message }, 409) : json(list())));
    render(<UniverseEmojiPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add emoji' }));
    const sheet = await screen.findByRole('dialog');
    const choose = (name: string) =>
      fireEvent.change(within(sheet).getByTestId('emoji-picture'), { target: { files: [new File(['x'], name, { type: 'image/gif' })] } });
    const add = () => within(sheet).getByRole('button', { name: 'Add emoji' }) as HTMLButtonElement;
    choose('dance.gif');
    fireEvent.click(add());

    expect((await within(sheet).findByRole('alert')).textContent).toBe(message);
    expect(add().disabled).toBe(true);

    choose('tea.png');
    expect(within(sheet).queryByRole('alert')).toBeNull();
    expect(add().disabled).toBe(false);
  });

  it('asks before removing', async () => {
    fetchMock.mockImplementation((_path: string, init?: RequestInit) => (init?.method === 'DELETE' ? json({ ok: true }) : json(list())));
    render(<UniverseEmojiPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove :karak:' }));
    expect(fetchMock.mock.calls.some(([, options]) => options?.method === 'DELETE')).toBe(false);

    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/universes/u1/emojis/karak', { method: 'DELETE' });
  });

  it.each([
    ['closes when the emoji is already gone', { error: 'not_found', message: 'Not found.' }, false],
    ['stays open and says so when the universe is no longer theirs', { error: 'Universe not found' }, true],
  ])('%s', async (_what, body, stays) => {
    fetchMock.mockImplementation((_path: string, init?: RequestInit) => (init?.method === 'DELETE' ? json(body, 404) : json(list())));
    render(<UniverseEmojiPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove :karak:' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove' }));

    if (stays) await waitFor(() => expect(addToast).toHaveBeenCalledWith({ description: 'That did not work. Try again.', variant: 'error' }));
    else await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByRole('dialog') !== null).toBe(stays);
  });

  it('keeps the list and says so when it cannot be read again', async () => {
    let gone = false;
    fetchMock.mockImplementation((_path: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        gone = true;
        return json({ ok: true });
      }
      return gone ? json({ error: 'failed' }, 500) : json(list());
    });
    render(<UniverseEmojiPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove :karak:' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove' }));

    expect((await screen.findByRole('alert')).textContent).toContain('We couldn’t load the latest emojis.');
    expect(screen.queryByTestId('emoji-list')).not.toBeNull();
  });

  it('waits for removal through Cancel, Escape and a tap outside, then allows retry after a refusal', async () => {
    let answer!: (response: Response) => void;
    fetchMock.mockImplementation((_path: string, init?: RequestInit) =>
      init?.method === 'DELETE' ? new Promise((resolve) => (answer = resolve)) : json(list()),
    );
    render(<UniverseEmojiPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove :karak:' }));
    const sheet = await screen.findByRole('dialog');
    const cancel = within(sheet).getByRole('button', { name: 'Cancel' });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Remove' }));
    expect(within(sheet).getByRole('button', { name: 'Removing…' })).toBeDisabled();
    expect(cancel).toBeDisabled();
    fireEvent.click(cancel);
    fireEvent.keyDown(document, { key: 'Escape' });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    fireEvent.pointerDown(document.body);
    expect(screen.getByRole('dialog')).toBe(sheet);

    await act(async () => answer(await json({ message: 'Please try again.' }, 409)));
    expect(addToast).toHaveBeenCalledWith({ description: 'Please try again.', variant: 'error' });
    expect(cancel).toBeEnabled();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Remove' }));
    await act(async () => answer(await json({ ok: true })));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('holds both picture pickers and the name until the answer and keeps the refused draft', async () => {
    let answer!: (response: Response) => void;
    fetchMock.mockImplementation((_path: string, init?: RequestInit) =>
      init?.method === 'POST' ? new Promise((resolve) => (answer = resolve)) : json(list()),
    );
    render(<UniverseEmojiPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add emoji' }));
    const sheet = within(await screen.findByRole('dialog'));
    const picture = new File(['x'], 'Coffee.png', { type: 'image/png' });
    const picker = sheet.getByTestId('emoji-picture') as HTMLInputElement;
    fireEvent.change(picker, { target: { files: [picture] } });
    const name = sheet.getByLabelText('Name');
    fireEvent.change(name, { target: { value: 'latte' } });
    fireEvent.click(sheet.getByRole('button', { name: 'Add emoji' }));
    const fields = [picker, name, sheet.getByRole('button', { name: 'Choose a picture' }), sheet.getByRole('button', { name: 'Change picture' })];
    for (const field of fields) expect(field).toBeDisabled();
    await act(async () => answer(await json({ message: 'Taken.' }, 409)));
    expect(sheet.getByRole('alert')).toHaveTextContent('Taken.');
    for (const field of fields) expect(field).toBeEnabled();
    expect(name).toHaveValue('latte');
    expect(picker.files?.[0]).toBe(picture);
  });

  it('holds every limit during a save and keeps the draft on refusal', async () => {
    let answer!: (response: Response) => void;
    fetchMock.mockImplementation((path: string) =>
      path === '/api/admin/emoji-limits' ? new Promise((resolve) => (answer = resolve)) : json(list({ canSetLimits: true })),
    );
    render(<UniverseEmojiPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Limits' }));
    const sheet = within(await screen.findByRole('dialog'));
    const still = sheet.getByLabelText('Still emojis per universe');
    fireEvent.change(still, { target: { value: '83' } });
    fireEvent.click(sheet.getByRole('button', { name: 'Save' }));
    const fields = sheet.getAllByRole('spinbutton');
    expect(fields).toHaveLength(4);
    for (const field of fields) expect(field).toBeDisabled();
    await act(async () => answer(await json({}, 400)));
    expect(sheet.getByRole('alert')).toHaveTextContent('Check the numbers and try again.');
    for (const field of fields) expect(field).toBeEnabled();
    expect(still).toHaveValue(83);
  });

  it('leaves a newly opened sheet alone when an earlier answer comes late', async () => {
    let answer: (response: unknown) => void = () => undefined;
    fetchMock.mockImplementation((_path: string, init?: RequestInit) =>
      init?.method === 'DELETE' ? new Promise((resolve) => (answer = resolve)) : json(list()),
    );
    const page = render(<UniverseEmojiPage />);
    const open = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Remove :karak:' }));
      return screen.findByRole('dialog');
    };
    fireEvent.click(within(await open()).getByRole('button', { name: 'Remove' }));
    // Leaving the page can still unmount the sheet while a request is pending.
    page.unmount();
    render(<UniverseEmojiPage />);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await open();

    await act(async () => answer(await json({ ok: true })));

    expect(screen.queryByRole('dialog')).not.toBeNull();
  });

  it('saves new limits for super admins', async () => {
    fetchMock.mockImplementation((path: string) => (path === '/api/admin/emoji-limits' ? json({}) : json(list({ canSetLimits: true }))));
    render(<UniverseEmojiPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Limits' }));
    const sheet = await screen.findByRole('dialog');
    fireEvent.change(within(sheet).getByLabelText('Still emojis per universe'), { target: { value: '80' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const [, init] = fetchMock.mock.calls.find(([path]) => path === '/api/admin/emoji-limits')!;
    expect(JSON.parse(init.body as string)).toEqual({ maxStill: 80, maxAnimated: 50, maxKilobytes: 256, maxDimension: 128 });
  });
});

describe("the universe page's emoji row", () => {
  it('shows nothing to someone with nothing to see or add', async () => {
    fetchMock.mockImplementation(() => json(list({ canAdd: false, emojis: [] })));
    const { container } = render(<UniverseEmojiRow universeId="u1" />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await Promise.resolve();
    expect(container.innerHTML).toBe('');
  });

  it('shows the pictures and the way to all of them', async () => {
    fetchMock.mockImplementation(() => json(list()));
    render(<UniverseEmojiRow universeId="u1" />);

    expect((await screen.findByTestId('emoji-row')).querySelectorAll('img')).toHaveLength(2);
    expect(screen.getByRole('link', { name: 'See all' }).getAttribute('href')).toBe('/admin/universes/u1/emoji');
  });
});

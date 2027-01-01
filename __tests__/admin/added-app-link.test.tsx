/** @jest-environment jsdom */

import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

/** "Add an App": "App website or MCP link". Universe's key only goes to an address the admin has seen. */

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

import { AddedAppSheet } from '@/app/admin/ai-providers/apps/added-apps';

const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
let found: unknown;
const sent = (path: string) => fetchMock.mock.calls.filter(([url]) => url === path).map(([, init]) => JSON.parse((init as { body: string }).body));
const settle = () => act(async () => jest.advanceTimersByTimeAsync(800));
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });

beforeEach(() => {
  jest.useFakeTimers();
  fetchMock.mockReset();
  fetchMock.mockImplementation((path: string) =>
    path.endsWith('/find-link') ? ok(found) : ok({ status: 'reached', actions: [{ name: 'song', title: 'Make a song', description: '' }], signIn: false, needsKey: false }),
  );
  render(<AddedAppSheet open app={null} onClose={jest.fn()} onSaved={jest.fn()} />);
});
afterEach(() => jest.useRealTimers());

const website = { status: 'found', serverUrl: 'https://mcp.songs.example/mcp', auth: 'key', name: 'Songs', logo: null, foundBy: 'registry' };

it('shows what it found for a website, and checks nothing until the admin says to use it', async () => {
  found = website;
  fireEvent.click(screen.getByTestId('apps-added-way-universe'));
  type('apps-added-key', 'sk-universe');
  type('apps-added-address', 'songs.example');
  await settle();
  await settle();
  expect(sent('/api/admin/added-apps/find-link')).toEqual([{ address: 'songs.example' }]);
  expect(screen.getByTestId('apps-added-found').textContent).toContain('https://mcp.songs.example/mcp');
  expect(sent('/api/admin/added-apps/check')).toEqual([]);
  expect((screen.getByTestId('apps-added-save') as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByTestId('apps-added-name') as HTMLInputElement).value).toBe('Songs');

  fireEvent.click(screen.getByTestId('apps-added-use-link'));
  await settle();
  expect((screen.getByTestId('apps-added-address') as HTMLInputElement).value).toBe('https://mcp.songs.example/mcp');
  // The key waits for its own tap, which names where it goes
  expect(sent('/api/admin/added-apps/check')).toEqual([]);
  expect(screen.getByTestId('apps-added-check-key').textContent).toBe('Check the key with mcp.songs.example');
  fireEvent.click(screen.getByTestId('apps-added-check-key'));
  await settle();
  expect(sent('/api/admin/added-apps/check')).toEqual([{ serverUrl: 'https://mcp.songs.example/mcp', access: 'universe', key: 'sk-universe' }]);
});

it('never sends a key by itself, and forgets it when the host changes', async () => {
  found = { ...website, foundBy: 'given' };
  fireEvent.click(screen.getByTestId('apps-added-way-universe'));
  type('apps-added-address', 'https://mcp.songs.example/mcp');
  await settle();
  await settle();
  type('apps-added-key', 'sk-universe');
  await settle();
  fireEvent.click(screen.getByTestId('apps-added-check-key'));
  await settle();
  const withKey = () => sent('/api/admin/added-apps/check').filter((body) => body.key);
  expect(withKey()).toHaveLength(1);

  found = { ...website, foundBy: 'given', serverUrl: 'https://mcp.songs.other/mcp' };
  type('apps-added-address', 'https://mcp.songs.other/mcp');
  await settle();
  await settle();
  expect(withKey()).toHaveLength(1);
  expect((screen.getByTestId('apps-added-key') as HTMLInputElement).value).toBe('');
});

it('uses a full MCP link as given, and picks the way from what it asks for', async () => {
  found = { ...website, foundBy: 'given' };
  type('apps-added-address', 'mcp.songs.example/mcp');
  await settle();
  await settle();
  expect(screen.queryByTestId('apps-added-found')).toBeNull();
  expect(screen.getByTestId('apps-added-way-own_key').getAttribute('aria-checked')).toBe('true');
  expect(sent('/api/admin/added-apps/check').at(-1)).toEqual({ serverUrl: 'https://mcp.songs.example/mcp', access: 'own_key' });
});

it('says when sign-ins finish at another site, and saves only for the host it showed', async () => {
  found = { ...website, auth: 'signIn', foundBy: 'given' };
  fetchMock.mockImplementation((path: string) =>
    path.endsWith('/find-link') ? ok(found) : ok({ status: 'reached', actions: [], signIn: true, needsKey: false, tokenHost: 'codes.other.example', tokenElsewhere: true }),
  );
  type('apps-added-address', 'https://mcp.songs.example/mcp');
  await settle();
  await settle();
  expect(screen.getByTestId('apps-added-elsewhere').textContent).toContain('codes.other.example');
  type('apps-added-blurb', 'Songs');
  await act(async () => {
    fireEvent.click(screen.getByTestId('apps-added-save'));
  });
  expect(sent('/api/admin/added-apps').at(-1)).toMatchObject({ tokenHost: 'codes.other.example' });
});

it('says when a website has no link, and checks nothing', async () => {
  found = { status: 'not_found', website: 'bakery.example' };
  type('apps-added-address', 'bakery.example');
  await settle();
  await settle();
  expect(screen.getByTestId('apps-added-link').textContent).toContain('No MCP link on this website');
  expect(screen.queryByTestId('apps-added-use-typed')).toBeNull();
  expect(sent('/api/admin/added-apps/check')).toEqual([]);
});

it('still takes a link with an unusual path, once the admin says so', async () => {
  found = { status: 'not_found', website: 'songs.example' };
  type('apps-added-address', 'songs.example/api/tools');
  await settle();
  await settle();
  expect(sent('/api/admin/added-apps/check')).toEqual([]);
  fireEvent.click(screen.getByTestId('apps-added-use-typed'));
  await settle();
  expect(sent('/api/admin/added-apps/check').at(-1)).toMatchObject({ serverUrl: 'https://songs.example/api/tools' });
});

it('asks before using a link found for a website, also when it did not say how it works', async () => {
  found = { status: 'unknown', serverUrl: 'https://mcp.songs.example/mcp', name: 'Songs' };
  type('apps-added-address', 'songs.example');
  await settle();
  await settle();
  expect(screen.getByTestId('apps-added-found').textContent).toContain('https://mcp.songs.example/mcp');
  expect(sent('/api/admin/added-apps/check')).toEqual([]);
  expect((screen.getByTestId('apps-added-save') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByTestId('apps-added-use-link'));
  await settle();
  expect(sent('/api/admin/added-apps/check').at(-1)).toMatchObject({ serverUrl: 'https://mcp.songs.example/mcp' });
});

it('uses a typed link that did not say how it works as it stands', async () => {
  found = { status: 'unknown', serverUrl: 'https://songs.example/mcp', name: 'Songs' };
  type('apps-added-address', 'songs.example/mcp');
  await settle();
  await settle();
  expect(screen.queryByTestId('apps-added-found')).toBeNull();
  expect(sent('/api/admin/added-apps/check').at(-1)).toMatchObject({ serverUrl: 'https://songs.example/mcp' });
});

it('looks again at where sign-ins finish when a save is refused', async () => {
  found = { ...website, auth: 'signIn', foundBy: 'given' };
  let host = 'codes.first.example';
  fetchMock.mockImplementation((path: string) => {
    if (path.endsWith('/find-link')) return ok(found);
    if (path.endsWith('/check')) return ok({ status: 'reached', actions: [], signIn: true, needsKey: false, tokenHost: host, tokenElsewhere: true });
    return Promise.resolve({ ok: false, status: 422, json: () => Promise.resolve({ error: 'The sign-in at this address changed since it was checked. Check it again.' }) });
  });
  type('apps-added-address', 'https://mcp.songs.example/mcp');
  await settle();
  await settle();
  type('apps-added-blurb', 'Songs');
  host = 'codes.second.example';
  await act(async () => {
    fireEvent.click(screen.getByTestId('apps-added-save'));
  });
  await settle();
  expect(screen.getByTestId('apps-added-elsewhere').textContent).toContain('codes.second.example');
});

it('shows the App sheet, address checks and price fields in Arabic while links and amounts stay left to right', async () => {
  const language = jest.spyOn(window.navigator, 'language', 'get').mockReturnValue('ar-KW');
  try {
    act(() => window.dispatchEvent(new Event('languagechange')));
    const sheet = screen.getByTestId('apps-added-sheet');
    expect(sheet).toHaveAttribute('lang', 'ar');
    expect(sheet).toHaveAttribute('dir', 'rtl');
    expect(sheet).toHaveTextContent('إضافة تطبيق');
    expect(screen.getByTestId('apps-added-address')).toHaveAttribute('dir', 'ltr');
    fireEvent.click(screen.getByTestId('apps-added-way-universe'));
    found = { ...website, foundBy: 'given' };
    type('apps-added-address', website.serverUrl);
    await settle();
    await settle();
    expect(screen.getByTestId('apps-added-checked')).toHaveTextContent('تمّ الاتصال');
    expect(sheet).toHaveTextContent('سعر الاستخدام الواحد');
    expect(screen.getByTestId('apps-added-price-song').parentElement).toHaveAttribute('dir', 'ltr');
    const price = screen.getByTestId('apps-added-price-song');
    expect(price).toHaveValue('');
    expect(price).not.toHaveAttribute('aria-invalid');
    expect(screen.queryByRole('alert')).toBeNull();
    type('apps-added-blurb', 'حفظ الملاحظات');
    expect(screen.getByTestId('apps-added-save')).toBeDisabled();
    type('apps-added-price-song', '١٫٢٫٣');
    expect(price).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('اكتب كل سعر');
    expect(screen.getByTestId('apps-added-save')).toBeDisabled();
    type('apps-added-price-song', '  ');
    expect(price).not.toHaveAttribute('aria-invalid');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('apps-added-save')).toBeDisabled();
    type('apps-added-price-song', '٠');
    expect(screen.getByTestId('apps-added-save')).toBeEnabled();
  } finally {
    language.mockRestore();
  }
});

it('requires the client ID before submitting a new secret on a saved App', async () => {
  cleanup();
  const app = { id: 'saved', key: 'ours-a', name: 'Music', company: '', blurb: 'Songs', serverUrl: website.serverUrl, revision: 'one', hasKey: true, actions: [] };
  render(<AddedAppSheet open app={{ ...app, access: 'signin' }} onClose={jest.fn()} onSaved={jest.fn()} />);
  fireEvent.click(screen.getByText('Advanced'));
  type('apps-added-client-secret', 'replacement');
  expect(screen.getByTestId('apps-added-client-id')).toHaveAttribute('aria-invalid', 'true');
  expect(screen.getByTestId('apps-added-save')).toBeDisabled();
  type('apps-added-client-id', 'id');
  await settle();
  await act(async () => { fireEvent.click(screen.getByTestId('apps-added-save')); });
  expect(sent('/api/admin/added-apps/saved')).toEqual([expect.objectContaining({ clientId: 'id', clientSecret: 'replacement' })]);
});

it('checks a changed link without sign-in for a legacy App and keeps its full name', async () => {
  cleanup();
  const app = { id: 'open', key: 'ours-open', name: 'A'.repeat(255), company: '', blurb: 'Songs', serverUrl: 'https://old.example/mcp', revision: 'one', hasKey: false, actions: [] };
  render(<AddedAppSheet open app={{ ...app, access: 'none' }} onClose={jest.fn()} onSaved={jest.fn()} />);
  expect(screen.queryByTestId('apps-added-way-signin')).toBeNull();
  expect(screen.getByTestId('apps-added-name')).toHaveAttribute('maxlength', '255');
  found = { ...website, foundBy: 'given' };
  type('apps-added-address', website.serverUrl);
  await settle();
  await settle();
  expect(sent('/api/admin/added-apps/check')).toEqual([{ id: 'open', access: 'none', serverUrl: website.serverUrl }]);
  await act(async () => { fireEvent.click(screen.getByTestId('apps-added-save')); });
  expect(sent('/api/admin/added-apps/open')).toEqual([{ serverUrl: website.serverUrl, revision: 'one', name: app.name, company: '', blurb: 'Songs' }]);
});

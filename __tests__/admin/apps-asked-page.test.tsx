/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

/** "Apps people asked for": the Apps that need a one-time setup, and the secret field that is written once and never read back. */

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
const replace = jest.fn();
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => replace }));
jest.mock('next/link', () => ({ __esModule: true, default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
// The side sheet is a portal that jsdom does not need: its content is shown in place
jest.mock('@/components/ui/sheet', () => ({
  Sheet: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  SheetContent: ({ children, ...rest }: { children: React.ReactNode }) => <div {...rest}>{children}</div>,
  SheetTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
}));

import AppsAskedPage from '@/app/admin/ai-providers/apps-asked/page';

const report = {
  needsSetup: [
    { key: 'buffer', name: 'Buffer', people: 3, waiting: 2, told: 0, setupKind: 'oauth', done: false },
    { key: 'telegram_x', name: 'Odd App', people: 1, waiting: 1, told: 0, setupKind: 'other', done: false },
  ],
  unknown: [{ name: 'Talabat', people: 5 }],
};
const info = (over: Record<string, unknown> = {}) => ({ key: 'buffer', name: 'Buffer', callbackUrl: 'https://backend.example/callback', canSetUp: true, extraFields: [], done: false, guideUrl: 'https://developers.example', ...over });

function serve(setup: Record<string, unknown> = info(), save: { status: number; body: unknown } = { status: 200, body: { ok: true, readyFor: 3 } }) {
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url === '/api/admin/app-asks') return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(report) });
    if (url.endsWith('/setup') && init?.method === 'POST') return Promise.resolve({ ok: save.status < 400, status: save.status, json: () => Promise.resolve(save.body) });
    if (url.endsWith('/setup')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(setup) });
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  replace.mockReset();
});

describe('Apps people asked for', () => {
  it('lists the Apps that need a setup with how many asked, a Set up button only where one can be done, and the names that are not Apps', async () => {
    serve();
    render(<AppsAskedPage />);
    expect(await screen.findByTestId('apps-asked-row-buffer')).toHaveTextContent('3 people');
    expect(screen.getByTestId('apps-asked-row-buffer')).toHaveTextContent('2 still waiting');
    expect(screen.getByTestId('apps-asked-setup-buffer')).toBeInTheDocument();
    expect(screen.queryByTestId('apps-asked-setup-telegram_x')).toBeNull();
    expect(screen.getByTestId('apps-asked-unknown')).toHaveTextContent('Talabat');
    // Plain words: never the provider, MCP, connector or tool
    expect(document.body.textContent).not.toMatch(/composio|connector|\bMCP\b|integration/i);
  });

  it('sends a person who is not a super admin away', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403, json: () => Promise.resolve({}) });
    render(<AppsAskedPage />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin'));
  });

  it('shows the provider’s own return address, keeps the secret in a password box, and sends it once, then clears it from the screen', async () => {
    serve();
    render(<AppsAskedPage />);
    fireEvent.click(await screen.findByTestId('apps-asked-setup-buffer'));
    expect(await screen.findByTestId('apps-asked-callback')).toHaveTextContent('https://backend.example/callback');
    const secret = screen.getByTestId('apps-asked-client-secret') as HTMLInputElement;
    expect(secret.type).toBe('password');
    const save = screen.getByTestId('apps-asked-save');
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByTestId('apps-asked-client-id'), { target: { value: 'cid-1' } });
    fireEvent.change(secret, { target: { value: 'SECRET-123' } });
    expect(save).not.toBeDisabled();
    fireEvent.click(save);
    expect(await screen.findByTestId('apps-asked-message')).toHaveTextContent('3 people who asked will be told it’s ready.');
    const post = fetchMock.mock.calls.find(([url, init]) => String(url).endsWith('/buffer/setup') && (init as RequestInit | undefined)?.method === 'POST');
    expect(JSON.parse(String((post![1] as RequestInit).body))).toEqual({ clientId: 'cid-1', clientSecret: 'SECRET-123' });
    // Nothing of the secret is left on the screen
    expect(document.body.innerHTML).not.toContain('SECRET-123');
    expect(secret.value).toBe('');
  });

  it('asks for what else the provider requires, as a password box when it is a secret, and sends it by name', async () => {
    serve(info({ extraFields: [{ name: 'generic_id', label: 'Application Bearer Token', secret: true, hint: 'From the developer app.' }] }));
    render(<AppsAskedPage />);
    fireEvent.click(await screen.findByTestId('apps-asked-setup-buffer'));
    const extra = (await screen.findByTestId('apps-asked-extra-generic_id')) as HTMLInputElement;
    expect(extra.type).toBe('password');
    fireEvent.change(screen.getByTestId('apps-asked-client-id'), { target: { value: 'cid' } });
    fireEvent.change(screen.getByTestId('apps-asked-client-secret'), { target: { value: 'sec' } });
    // Not enough until the extra one is filled in too
    expect(screen.getByTestId('apps-asked-save')).toBeDisabled();
    fireEvent.change(extra, { target: { value: 'BEARER-9' } });
    fireEvent.click(screen.getByTestId('apps-asked-save'));
    await screen.findByTestId('apps-asked-message');
    const sent = JSON.parse(String((fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST').pop()![1] as RequestInit).body));
    expect(sent).toEqual({ clientId: 'cid', clientSecret: 'sec', extra: { generic_id: 'BEARER-9' } });
    expect(document.body.innerHTML).not.toContain('BEARER-9');
  });

  it('says what went wrong in the words the server gave, and keeps what was typed so it can be tried again', async () => {
    serve(info(), { status: 422, body: { error: 'refused', message: 'The App’s sign-in did not accept those. Check the client ID and secret and try again.' } });
    render(<AppsAskedPage />);
    fireEvent.click(await screen.findByTestId('apps-asked-setup-buffer'));
    fireEvent.change(await screen.findByTestId('apps-asked-client-id'), { target: { value: 'cid' } });
    fireEvent.change(screen.getByTestId('apps-asked-client-secret'), { target: { value: 'sec' } });
    fireEvent.click(screen.getByTestId('apps-asked-save'));
    expect(await screen.findByRole('alert')).toHaveTextContent('did not accept those');
    expect((screen.getByTestId('apps-asked-client-id') as HTMLInputElement).value).toBe('cid');
  });

  it('says when the provider gave no address to register, and when the App cannot be set up here', async () => {
    serve(info({ callbackUrl: null }));
    const first = render(<AppsAskedPage />);
    fireEvent.click(await screen.findByTestId('apps-asked-setup-buffer'));
    expect(await screen.findByTestId('apps-asked-no-callback')).toBeInTheDocument();
    first.unmount();
    serve(info({ canSetUp: false }));
    render(<AppsAskedPage />);
    fireEvent.click(await screen.findByTestId('apps-asked-setup-buffer'));
    expect(await screen.findByText('This App cannot be set up here yet.')).toBeInTheDocument();
  });

  it('reads the list now and says how it went', async () => {
    serve();
    render(<AppsAskedPage />);
    await screen.findByTestId('apps-asked-row-buffer');
    fetchMock.mockImplementation((url: string) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(url.endsWith('/refresh') ? { outcome: { status: 'held_back' } } : report) }));
    fireEvent.click(screen.getByTestId('apps-asked-refresh'));
    expect(await screen.findByTestId('apps-asked-refresh-note')).toHaveTextContent('much shorter');
  });

  it('counts only the Apps still waiting for a setup in the figure, and keeps the finished ones in the list', async () => {
    const done = { needsSetup: [...report.needsSetup, { key: 'shopify', name: 'Shopify', people: 2, waiting: 0, told: 0, setupKind: 'oauth', done: true }], unknown: [] };
    fetchMock.mockImplementation((url: string) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(url === '/api/admin/app-asks' ? done : {}) }));
    render(<AppsAskedPage />);
    expect(await screen.findByTestId('apps-asked-row-shopify')).toBeInTheDocument();
    expect(screen.getByText('Apps need setup').parentElement).toHaveTextContent(/^2\s*Apps need setup/);
  });

  it('reads the report again only after a list that was really read, and says how short a held back list was', async () => {
    serve();
    render(<AppsAskedPage />);
    await screen.findByTestId('apps-asked-row-buffer');
    const reads = () => fetchMock.mock.calls.filter(([url]) => url === '/api/admin/app-asks').length;
    expect(reads()).toBe(1);
    const answer = (outcome: Record<string, unknown>) =>
      fetchMock.mockImplementation((url: string) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(url.endsWith('/refresh') ? { outcome } : report) }));
    for (const outcome of [{ status: 'held_back', count: 10, kept: 2000 }, { status: 'busy' }, { status: 'failed' }]) {
      answer(outcome);
      fireEvent.click(screen.getByTestId('apps-asked-refresh'));
      await waitFor(() => expect(screen.getByTestId('apps-asked-refresh')).not.toBeDisabled());
    }
    expect(reads()).toBe(1);
    answer({ status: 'held_back', count: 10, kept: 2000 });
    fireEvent.click(screen.getByTestId('apps-asked-refresh'));
    expect(await screen.findByTestId('apps-asked-refresh-note')).toHaveTextContent('10 Apps, against 2,000 kept');
    answer({ status: 'refreshed', count: 2000 });
    fireEvent.click(screen.getByTestId('apps-asked-refresh'));
    await waitFor(() => expect(reads()).toBe(2));
    expect(await screen.findByTestId('apps-asked-refresh-note')).toHaveTextContent('up to date');
  });
});

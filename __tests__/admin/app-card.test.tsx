/** @jest-environment jsdom */
/** A custom App's card says one thing, and its key is replaced without removing the App. */
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AppCard, type McpServer } from '@/app/admin/bots/[id]/mcp-servers/app-card';
import { ar, en } from '@/app/admin/bots/[id]/mcp-servers/app-card-words';
import { ReplaceKeySheet } from '@/app/admin/bots/[id]/mcp-servers/replace-key-sheet';
import { authenticatedFetch } from '@/lib/client-auth';

jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: jest.fn() }));
const fetcher = authenticatedFetch as jest.Mock;

const STITCH: McpServer = {
  id: 's1', botId: 'b1', name: 'Stitch', serverUrl: 'https://stitch.googleapis.com/mcp', authType: 'api-key', enabled: true, keyHeader: 'X-API-Key',
  lastTestedAt: '2026-12-25T10:00:00.000Z', lastTestResult: { success: true, toolCount: 2, toolNames: ['list_projects', 'get_screen'] },
  createdAt: '', updatedAt: '',
};
const noop = () => {};
const card = (server: McpServer, arabic = false, onReplaceKey = noop) =>
  render(<AppCard server={server} words={arabic ? ar : en} arabic={arabic} testing={false} testBroke={false} signingIn={false} onTest={noop} onToggle={noop} onDelete={noop} onReplaceKey={onReplaceKey} onSignIn={noop} />);

beforeEach(() => jest.clearAllMocks());

it('says refused and nothing that contradicts it, with what to check', () => {
  const replace = jest.fn();
  card({ ...STITCH, signInLostAt: new Date().toISOString() }, false, replace);
  expect(screen.getByTestId('app-status')).toHaveTextContent('Key refused');
  expect(screen.getByTestId('app-card')).not.toHaveTextContent(/Connected|Sign-in|Working/);
  expect(screen.getByTestId('app-what-to-check')).toHaveTextContent('Google apps look for X-Goog-Api-Key. This one is set to X-API-Key.');
  fireEvent.click(screen.getByRole('button', { name: 'Replace key' }));
  expect(replace).toHaveBeenCalledTimes(1);
});

it('does not say working from a list alone', () => {
  card(STITCH);
  expect(screen.getByTestId('app-status')).toHaveTextContent('Key not checked');
  expect(screen.getByText('2 things it can do')).toBeInTheDocument();
});

it('says working once a call was accepted', () => {
  card({ ...STITCH, lastWorkedAt: new Date().toISOString() });
  expect(screen.getByTestId('app-status')).toHaveTextContent('Working');
  expect(screen.getByTestId('app-status-line')).toHaveTextContent('accepted this Brick’s key');
});

it('offers no key replacement for an app lent to the Brick', () => {
  card({ ...STITCH, connectionId: 'c1', signInLostAt: new Date().toISOString() });
  expect(screen.queryByRole('button', { name: 'Replace key' })).not.toBeInTheDocument();
  expect(screen.getByTestId('app-status-line')).toHaveTextContent('Open the App in Apps and choose Replace key.');
});

it('tells a borrower to ask whoever shared the App, never to disconnect or change it', () => {
  const lent = { ...STITCH, connectionId: 'c1', borrowed: true, signInLostAt: new Date().toISOString() };
  const ask = 'Stitch needs to be reconnected. Ask the person who shared it with you to reconnect it in Apps.';
  const { unmount } = card(lent);
  expect(screen.getByTestId('app-status-line')).toHaveTextContent(ask);
  unmount();
  const signIn = card({ ...lent, authType: 'oauth', oauthConnected: false });
  expect(screen.getByTestId('app-status-line')).toHaveTextContent(ask);
  expect(screen.queryByRole('button', { name: /Reconnect|Sign in/ })).not.toBeInTheDocument();
  signIn.unmount();
  card({ ...lent, authType: 'none', hasHeaders: true, headers: null });
  expect(screen.getByTestId('app-status-line')).toHaveTextContent('Stitch rejected an extra header. Ask the owner to update the server settings.');
  expect(screen.getByTestId('app-card')).not.toHaveTextContent(/disconnect|Edit server/);
});

it('leaves Test out for a borrower, and every line that asks them to press it', () => {
  card({ ...STITCH, connectionId: 'c1', borrowed: true, lastTestedAt: null, lastTestResult: null });
  expect(screen.queryByRole('button', { name: 'Test' })).not.toBeInTheDocument();
  expect(screen.getByTestId('app-card')).not.toHaveTextContent('Press Test');
});

it('reads right to left in Arabic', () => {
  card({ ...STITCH, signInLostAt: new Date().toISOString() }, true);
  expect(screen.getByTestId('app-card')).toHaveAttribute('dir', 'rtl');
  expect(screen.getByTestId('app-status')).toHaveTextContent('المفتاح مرفوض');
});

it('checks a new key before saving, says refused, then accepted after the header is changed', async () => {
  fetcher.mockResolvedValueOnce({ ok: true, json: async () => ({ saved: false, check: 'refused', success: false }) });
  const closed = jest.fn();
  render(<ReplaceKeySheet botId="b1" server={STITCH} words={en} arabic={false} onClose={closed} />);
  const save = screen.getByRole('button', { name: 'Save and check' });
  expect(save).toBeDisabled();
  fireEvent.change(screen.getByLabelText('New key'), { target: { value: 'secret' } });
  fireEvent.click(save);
  expect(await screen.findByRole('alert')).toHaveTextContent('Stitch didn’t accept it. Change the header name above, then check again. The key you had is still saved.');
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ key: 'secret', header: 'X-API-Key' });

  fetcher.mockResolvedValueOnce({ ok: true, json: async () => ({ saved: true, check: 'accepted', success: true }) });
  fireEvent.click(screen.getByRole('button', { name: 'Use it' }));
  expect(screen.getByLabelText('Header name')).toHaveValue('X-Goog-Api-Key');
  fireEvent.click(screen.getByRole('button', { name: 'Save and check' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Your Brick can use Stitch now.');
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  await waitFor(() => expect(closed).toHaveBeenCalledWith(true));
});

it('says it could not save, not that the key was refused, when the app answered with an error', async () => {
  fetcher.mockResolvedValueOnce({ ok: true, json: async () => ({ saved: false, success: false, error: 'Initialize error: something broke' }) });
  render(<ReplaceKeySheet botId="b1" server={STITCH} words={en} arabic={false} onClose={jest.fn()} />);
  fireEvent.change(screen.getByLabelText('New key'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save and check' }));
  expect(await screen.findByText('Couldn’t save it. Try again. The key you had is still saved.')).toBeInTheDocument();
  expect(screen.queryByText('Key refused')).not.toBeInTheDocument();
});

it('keeps Reconnect for a signed-out app that did not answer', () => {
  card({ ...STITCH, authType: 'oauth', oauthConnected: false, oauthReconnectRequired: true, noAnswerAt: '2026-12-25T10:00:00Z' });
  expect(screen.getByRole('button', { name: en.reconnect })).toBeTruthy();
});

it('takes hidden extra headers into account when it says what was refused', () => {
  card({ ...STITCH, authType: 'none', headers: null, hasHeaders: true, signInLostAt: '2026-12-25T10:00:00Z' });
  expect(screen.getByTestId('app-status').textContent).toContain(en.extraRejected);
});

it('says the key was accepted for an app whose extra header is saved but not shown', () => {
  card({ ...STITCH, authType: 'none', headers: null, hasHeaders: true, lastWorkedAt: new Date().toISOString() });
  expect(screen.getByTestId('app-status-line')).toHaveTextContent('accepted this Brick’s key');
});

it('asks about deleting in the card’s language', () => {
  card(STITCH, true);
  fireEvent.click(screen.getByRole('button', { name: ar.deleteLabel('Stitch') }));
  const box = screen.getByRole('alertdialog');
  expect(box).toHaveAttribute('dir', 'rtl');
  expect(box).toHaveAttribute('lang', 'ar');
  expect(box).toHaveTextContent(ar.deleteBody('Stitch'));
  expect(box).not.toHaveTextContent(/Delete|Cancel/);
});

it('names the extra header, not a key, and where it is changed', () => {
  card({ ...STITCH, authType: 'none', headers: null, hasHeaders: true, signInLostAt: '2026-12-25T10:00:00Z' });
  expect(screen.getByTestId('app-status')).toHaveTextContent('Extra header rejected');
  expect(screen.getByTestId('app-status-line')).toHaveTextContent('tap Edit server to change it');
});

it('does not send a lent App to Edit server', () => {
  card({ ...STITCH, authType: 'none', headers: null, hasHeaders: false, connectionId: 'c1', signInLostAt: '2026-12-25T10:00:00Z' });
  expect(screen.getByTestId('app-status-line')).toHaveTextContent(en.needsSignInShared('Stitch'));
  expect(screen.getByTestId('app-status-line')).not.toHaveTextContent('Edit server');
});

it('speaks of the extra header, not the key, when one goes in the key’s place', () => {
  const over = { ...STITCH, headers: null, hasHeaders: true, headerStandsIn: true };
  card({ ...over, signInLostAt: '2026-12-25T10:00:00Z' });
  expect(screen.getByTestId('app-status')).toHaveTextContent('Extra header rejected');
  expect(screen.getByTestId('app-status-line')).toHaveTextContent('tap Edit server to change it');
  expect(screen.queryByRole('button', { name: en.replaceKey })).toBeNull();
  expect(screen.queryByTestId('app-what-to-check')).toBeNull();
});

it('says nothing was accepted of a key that an extra header stands in for', () => {
  card({ ...STITCH, headerStandsIn: true, lastWorkedAt: new Date().toISOString() });
  expect(screen.getByTestId('app-status')).toHaveTextContent(en.status.working);
  expect(screen.queryByTestId('app-status-line')).toBeNull();
});

it('offers no new sign-in when what was refused is a header sent in its place', () => {
  card({ ...STITCH, authType: 'oauth', oauthConnected: true, headerStandsIn: true, signInLostAt: '2026-12-25T10:00:00Z' });
  expect(screen.getByTestId('app-status')).toHaveTextContent('Extra header rejected');
  expect(screen.queryByRole('button', { name: en.reconnect })).toBeNull();
});

it('says a typed key was rejected and the old one is kept', async () => {
  fetcher.mockResolvedValueOnce({ ok: true, json: async () => ({ saved: false, check: 'refused', success: false }) });
  render(<ReplaceKeySheet botId="b1" server={{ ...STITCH, serverUrl: 'https://tools.quaybakery.example/mcp' }} words={en} arabic={false} onClose={jest.fn()} />);
  fireEvent.change(screen.getByLabelText('New key'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save and check' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Stitch rejected the new key. Your previous key is still saved.');
});

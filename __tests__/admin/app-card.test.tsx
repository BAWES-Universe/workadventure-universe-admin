/** @jest-environment jsdom */
/** A custom App's card says one thing, and its key is replaced without removing the App. */
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import BotMcpServersPage from '@/app/admin/bots/[id]/mcp-servers/page';
import { AppCard, type McpServer } from '@/app/admin/bots/[id]/mcp-servers/app-card';
import { ar, en } from '@/app/admin/bots/[id]/mcp-servers/app-card-words';
import { ReplaceKeySheet } from '@/app/admin/bots/[id]/mcp-servers/replace-key-sheet';
import { authenticatedFetch } from '@/lib/client-auth';

jest.mock('next/navigation', () => {
  const router = { push: jest.fn() };
  return { useRouter: () => router };
});
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: jest.fn() }));
const fetcher = authenticatedFetch as jest.Mock;

const STITCH: McpServer = {
  id: 's1', botId: 'b1', name: 'Stitch', serverUrl: 'https://stitch.googleapis.com/mcp', authType: 'api-key', enabled: true, keyHeader: 'X-API-Key',
  lastTestedAt: '2026-12-25T10:00:00.000Z', lastTestResult: { success: true, toolCount: 2, toolNames: ['list_projects', 'get_screen'] },
  createdAt: '', updatedAt: '',
};
const noop = () => {};
/** What the sheet reads: the key address answers from `saves` in turn, the list from `reads` (the last one stays). */
function answers(saves: unknown[], reads: (Partial<McpServer> | null)[] = [{}]) {
  fetcher.mockImplementation(async (url: string) => {
    if (url.endsWith('/key')) {
      const next = saves.shift();
      if (next instanceof Error) throw next;
      return next;
    }
    const now = reads.length > 1 ? reads.shift() : reads[0];
    if (!now) throw new Error('offline');
    return { ok: true, status: 200, json: async () => [{ ...STITCH, ...now }] };
  });
}
const said = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });
const sent = () => fetcher.mock.calls.filter(([url]) => String(url).endsWith('/key'));
const card = (server: McpServer, arabic = false, onReplaceKey = noop) =>
  render(<AppCard server={server} words={arabic ? ar : en} arabic={arabic} testing={false} testBroke={false} signingIn={false} onTest={noop} onToggle={noop} onDelete={noop} onReplaceKey={onReplaceKey} onSignIn={noop} />);

beforeEach(() => jest.clearAllMocks());

it('discards a late refusal when the refreshed list has a different sign-in', async () => {
  const first = { ...STITCH, authType: 'oauth', oauthConnected: true, testRevision: 'first', lastTestedAt: null, lastTestResult: null };
  let reads = 0;
  fetcher.mockImplementation(async (url: string) => {
    if (url === '/api/auth/me') return said({});
    if (url.endsWith('/test')) return said({ success: false, status: 401, testRevision: 'first', testedAt: '2026-12-26T00:00:00Z' });
    return said([++reads === 1 ? first : { ...first, name: 'Signed in again', testRevision: 'second' }]);
  });
  render(<BotMcpServersPage params={Promise.resolve({ id: 'b1' })} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Test' }));
  await screen.findByText('Signed in again');
  expect(fetcher).toHaveBeenCalledWith('/api/bots/b1/mcp-servers/s1/test', expect.objectContaining({ headers: { 'X-Mcp-Test-Revision': 'first' } }));
  expect(screen.getByTestId('app-status')).toHaveTextContent(en.status['signed-in']);
});

it('says refused and nothing that contradicts it, with what to check', () => {
  const replace = jest.fn();
  card({ ...STITCH, signInLostAt: new Date().toISOString() }, false, replace);
  expect(screen.getByTestId('app-status')).toHaveTextContent('Key refused');
  expect(screen.getByTestId('app-card')).not.toHaveTextContent(/Connected|Sign-in|Working/);
  expect(screen.getByTestId('app-what-to-check')).toHaveTextContent('This App looks for X-Goog-Api-Key. This one is set to X-API-Key.');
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
  answers([said({ saved: false, check: 'refused', success: false }), said({ saved: true, check: 'accepted', success: true })]);
  const closed = jest.fn();
  render(<ReplaceKeySheet botId="b1" server={STITCH} words={en} arabic={false} onClose={closed} />);
  const save = screen.getByRole('button', { name: 'Save and check' });
  expect(save).toBeDisabled();
  fireEvent.change(screen.getByLabelText('New key'), { target: { value: 'secret' } });
  fireEvent.click(save);
  expect(await screen.findByRole('alert')).toHaveTextContent('Stitch didn’t accept it. Change the header name above, then check again. The key you had is still saved.');
  expect(JSON.parse(sent()[0][1].body)).toEqual({ key: 'secret', header: 'X-API-Key', keySaveId: expect.any(String) });

  fireEvent.click(screen.getByRole('button', { name: 'Use it' }));
  expect(screen.getByLabelText('Header name')).toHaveValue('X-Goog-Api-Key');
  fireEvent.click(screen.getByRole('button', { name: 'Save and check' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Your Brick can use Stitch now.');
  expect(JSON.parse(sent()[1][1].body).keySaveId).not.toEqual(JSON.parse(sent()[0][1].body).keySaveId);
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  await waitFor(() => expect(closed).toHaveBeenCalledWith(true));
});

it('says it could not save, not that the key was refused, when the app answered with an error', async () => {
  answers([said({ saved: false, success: false, error: 'Initialize error: something broke' })]);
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
  answers([said({ saved: false, check: 'refused', success: false })]);
  render(<ReplaceKeySheet botId="b1" server={{ ...STITCH, serverUrl: 'https://tools.quaybakery.example/mcp' }} words={en} arabic={false} onClose={jest.fn()} />);
  fireEvent.change(screen.getByLabelText('New key'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save and check' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Stitch rejected the new key. Your previous key is still saved.');
});

describe('when the answer to a save never arrives', () => {
  const keySaveId = '5fe22991-af68-4372-a798-010e8e22e3b7';
  beforeEach(() => { jest.spyOn(crypto, 'randomUUID').mockReturnValue(keySaveId); });
  const BEFORE = '2026-12-20T10:00:00.000Z';
  const SAVED = '2026-12-29T10:00:00.000Z';
  const open = (closed = jest.fn()) => {
    render(<ReplaceKeySheet botId="b1" server={{ ...STITCH, reconnectedAt: BEFORE }} words={en} arabic={false} onClose={closed} />);
    fireEvent.change(screen.getByLabelText('New key'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save and check' }));
    return closed;
  };
  const checked = (check: 'accepted' | 'unchecked') => ({ reconnectedAt: SAVED, lastTestedAt: SAVED, lastTestResult: { success: true, toolCount: 2, toolNames: [], check, keySaveId } });

  it.each([
    ['the connection dropped', new Error('network')],
    ['the server failed after writing', said({ error: 'Internal server error' }, 500)],
    ['a gateway answered instead', { ok: false, status: 504, json: async () => Promise.reject(new Error('not JSON')) }],
  ])('reads the App and shows it saved, with one save and no second check (%s)', async (_, answer) => {
    answers([answer], [checked('accepted')]);
    const closed = open();
    expect(await screen.findByRole('status')).toHaveTextContent('Your Brick can use Stitch now.');
    expect(sent()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(closed).toHaveBeenCalledWith(true);
  });

  it.each([
    ['nothing was checked since', { reconnectedAt: SAVED, lastTestedAt: BEFORE, lastTestResult: checked('accepted').lastTestResult }, en.savedNotChecked],
    ['the check could not tell', checked('unchecked'), en.cantTell('Stitch')],
  ])('never says it works when it was not checked (%s)', async (_, now, line) => {
    answers([new Error('network')], [now]);
    open();
    expect(await screen.findByRole('status')).toHaveTextContent(line);
    expect(screen.getByRole('status')).not.toHaveTextContent(/accepted|can use/);
  });

  const later = (ms: number) => {
    const from = Date.now();
    return jest.spyOn(Date, 'now').mockReturnValue(from + ms);
  };
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['the connection dropped', new Error('network')],
    ['a gateway answered', said({ error: 'Bad gateway' }, 502)],
  ])('does not say it was not saved while Orbit may still be checking, and finds it saved on a second look (%s)', async (_, answer) => {
    answers([answer], [{ reconnectedAt: BEFORE }, checked('accepted')]);
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent(en.cantTellSaved);
    expect(screen.getByRole('alert')).not.toHaveTextContent(en.saveFailed);
    fireEvent.click(screen.getByRole('button', { name: en.lookAgain }));
    expect(await screen.findByRole('status')).toHaveTextContent('Your Brick can use Stitch now.');
    expect(sent()).toHaveLength(1);
  });

  it.each([
    ['another tab saved a different key', '7844f17a-666f-4631-82e1-a4d14c96da5d'],
    ['a later manual Test replaced the saved result', undefined],
  ])('keeps a lost reply unknown even with a newer accepted check when %s', async (_, otherId) => {
    const newer = checked('accepted');
    answers([new Error('network')], [{ ...newer, lastTestResult: { ...newer.lastTestResult, keySaveId: otherId } }]);
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent(en.cantTellSaved);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('button', { name: en.lookAgain })).toBeEnabled();
    expect(sent()).toHaveLength(1);
  });

  it('keeps an uncertain save unknown beyond the check limit', async () => {
    answers([new Error('network')], [{ reconnectedAt: BEFORE }]);
    const closed = open();
    expect(await screen.findByRole('alert')).toHaveTextContent(en.cantTellSaved);
    later(130_000);
    fireEvent.click(screen.getByRole('button', { name: en.lookAgain }));
    await waitFor(() => expect(screen.getByRole('button', { name: en.lookAgain })).toBeEnabled());
    expect(screen.getByRole('alert')).toHaveTextContent(en.cantTellSaved);
    expect(screen.queryByText(en.saveFailed)).toBeNull();
    expect(sent()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: en.close }));
    expect(closed).toHaveBeenCalledWith(true);
  });

  it('stays uncertain when Orbit answered with an error and nothing changed', async () => {
    answers([said({ error: 'Internal server error' }, 500)], [{ reconnectedAt: BEFORE }]);
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent(en.cantTellSaved);
    expect(screen.getByRole('button', { name: en.lookAgain })).toBeEnabled();
  });

  it('says it cannot tell when the App cannot be read either, and looks again without saving again', async () => {
    answers([new Error('network')], [null, checked('accepted')]);
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent(en.cantTellSaved);
    expect(screen.queryByRole('button', { name: 'Save and check' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: en.lookAgain }));
    expect(await screen.findByRole('status')).toHaveTextContent('Your Brick can use Stitch now.');
    expect(sent()).toHaveLength(1);
  });
});

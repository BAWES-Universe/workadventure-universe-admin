/** @jest-environment jsdom */

import React, { Suspense } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/** "How should people's accounts connect?", one App's page, built to the approved pictures of 25 Dec. */

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
const replace = jest.fn();
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => replace }));
// The address comes to the page as a promise it reads with `use`: here the key is read at once
jest.mock('react', () => ({ ...jest.requireActual('react'), use: (value: unknown) => value }));

import AppConnectPage from '@/app/admin/ai-providers/apps/[key]/page';
import { resolveRoute } from '@/app/admin/config/routes';
import { connectWords, connectWordsAr } from '@/lib/app-demand-words';

const view = (over: Record<string, unknown> = {}) => ({
  available: true,
  name: 'Linear',
  on: false,
  address: '',
  hasClient: false,
  logo: null,
  connected: 38,
  uses: 312,
  actions: 'changes',
  readyMadeOn: true,
  readyMadeNeedsSetup: false,
  typedIn: false,
  codesEnded: null,
  register: { name: 'Universe', logo: 'https://orbit.example/assets/icon-512x512.png', returnAddress: 'https://orbit.example/api/mcp/oauth/callback' },
  brick: { name: 'Scout', playUrl: 'https://play.example' },
  ...over,
});

const works = { status: 'works', serverUrl: 'https://mcp.linear.app/mcp', tokenHost: 'mcp.linear.app', tokenElsewhere: false, checkedAt: '2026-12-25T06:14:00.000Z' };

type Reply = { status?: number; body: unknown };
/** The page's server: what it reads, what a check says and what a save answers. A save that works changes what is read next. */
function serve(options: { page?: ReturnType<typeof view>; check?: unknown; put?: (body: Record<string, unknown>) => Reply } = {}) {
  let page = options.page ?? view();
  fetchMock.mockImplementation((_url: string, init?: { method?: string; body?: string }) => {
    const answer = ({ status = 200, body }: Reply) => Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body) });
    if (init?.method === 'POST') return answer({ body: options.check ?? works });
    if (init?.method === 'PUT') {
      const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
      const said = options.put?.(body) ?? { body: {} };
      if ((said.status ?? 200) < 300) page = { ...page, on: !!body.on, address: (body.serverUrl as string | undefined) ?? page.address };
      return answer(said);
    }
    return answer({ body: page });
  });
}

const sent = (method: string) => fetchMock.mock.calls.filter(([, init]) => init?.method === method).map(([url, init]) => [url, JSON.parse(init.body)]);
const open = async () => {
  render(
    <Suspense fallback={null}>
      <AppConnectPage params={{ key: 'linear' } as unknown as Promise<{ key: string }>} />
    </Suspense>,
  );
  await screen.findByTestId('connect-people');
};
const click = async (testId: string) => {
  await act(async () => {
    fireEvent.click(screen.getByTestId(testId));
  });
};

beforeEach(() => {
  fetchMock.mockReset();
  replace.mockReset();
});

describe('How an App’s accounts connect', () => {
  it('goes back to the Apps, from the bar at the top of Orbit', () => {
    expect(resolveRoute('/admin/ai-providers/apps/linear')).toEqual(expect.objectContaining({ parent: '/admin/ai-providers/apps', parentTitle: 'Apps' }));
    expect(resolveRoute('/admin/ai-providers/apps')).toEqual(expect.objectContaining({ title: 'Apps', parent: '/admin/ai-providers' }));
  });

  it('shows both ways, what each costs Universe, how many have it, and that they keep what they have', async () => {
    serve({ page: view({ on: true, address: 'https://mcp.linear.app/mcp' }) });
    await open();
    expect(screen.getByTestId('connect-people')).toHaveTextContent('38 people use it');
    expect(screen.getByText('How should people’s Linear accounts connect?')).toBeInTheDocument();
    expect(screen.getByTestId('connect-straight')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('connect-composio')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('connect-link')).toHaveTextContent('mcp.linear.app/mcp');
    await waitFor(() => expect(screen.getByTestId('connect-checked')).toHaveTextContent(/^Checked today, /));
    expect(screen.getByTestId('connect-status')).toHaveTextContent('Working');
    expect(screen.getByText('Costs Universe nothing')).toBeInTheDocument();
    expect(screen.getByText('Each use costs Universe a small amount')).toBeInTheDocument();
    expect(screen.getByTestId('connect-uses')).toHaveTextContent('312 uses this month');
    expect(screen.getByTestId('connect-keep')).toHaveTextContent('The 38 people already connected keep what they have. This is for new ones, and you can switch back any time.');
    // No badge that says which to take, and nothing about renewing a secret
    expect(screen.queryByText(/recommended/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/once a year|expires/i)).not.toBeInTheDocument();
  });

  it('claims neither working nor not working when the check of the saved link does not answer, and checks it again on a tap', async () => {
    let checks = 0;
    serve({ page: view({ on: true, address: works.serverUrl }) });
    const answers = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: { method?: string }) => (init?.method === 'POST' && ++checks === 1 ? Promise.reject(new Error('offline')) : answers(url, init)));
    await open();
    await screen.findByTestId('connect-unchecked');
    expect(screen.queryByTestId('connect-status')).toBeNull();

    await click('connect-recheck');
    expect(await screen.findByTestId('connect-status')).toHaveTextContent(connectWords.working);
    expect(screen.queryByTestId('connect-unchecked')).toBeNull();
    expect(screen.getByTestId('connect-straight')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('connect-link')).toHaveTextContent('mcp.linear.app/mcp');
    expect(sent('PUT')).toEqual([]);
  });

  it('turns the saved link on only with where sign-ins finish, saying first when that is another site', async () => {
    serve({ page: view({ address: works.serverUrl }) });
    await open();
    await screen.findByTestId('connect-checked');
    await click('connect-straight');
    expect(sent('PUT')).toEqual([['/api/admin/apps-sign-in/linear', { on: true, serverUrl: works.serverUrl, tokenHost: 'mcp.linear.app' }]]);
  });

  it('checks the saved link before turning it on when no check answered, and waits for a second tap when sign-ins finish elsewhere', async () => {
    let checks = 0;
    serve({ page: view({ address: works.serverUrl }), check: { ...works, tokenHost: 'codes.elsewhere.example', tokenElsewhere: true } });
    const answers = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: { method?: string }) => (init?.method === 'POST' && ++checks === 1 ? Promise.reject(new Error('offline')) : answers(url, init)));
    await open();
    await screen.findByTestId('connect-unchecked');
    await click('connect-straight');
    expect(await screen.findByTestId('connect-elsewhere')).toHaveTextContent('codes.elsewhere.example');
    expect(sent('PUT')).toEqual([]);
    await click('connect-straight');
    expect(sent('PUT')).toEqual([['/api/admin/apps-sign-in/linear', { on: true, serverUrl: works.serverUrl, tokenHost: 'codes.elsewhere.example' }]]);
  });

  it('says “Not working” and why when a finished check of the saved link finds no sign-in', async () => {
    serve({ page: view({ on: true, address: works.serverUrl }), check: { status: 'none', reason: 'no_sign_in' } });
    await open();
    expect(await screen.findByTestId('connect-status')).toHaveTextContent(connectWords.notWorking);
    expect(screen.getByTestId('connect-problem')).toHaveTextContent(connectWords.noSignIn('Linear'));
    expect(screen.queryByTestId('connect-unchecked')).toBeNull();
  });

  /** The page's server with every check after the first `answered` held back until it is let go. */
  const holdChecks = (answered: number) => {
    const held: (() => void)[] = [];
    const answers = fetchMock.getMockImplementation()!;
    let checks = 0;
    fetchMock.mockImplementation((url: string, init?: { method?: string }) =>
      init?.method === 'POST' && ++checks > answered ? new Promise((resolve) => held.push(() => resolve(answers(url, init)))) : answers(url, init));
    return () =>
      act(async () => {
        held.splice(0).forEach((go) => go());
      });
  };

  it('keeps Composio when it is picked while a new link is still being checked', async () => {
    const other = 'https://mcp.linear.app/other';
    serve({ page: view({ on: true, address: works.serverUrl }), check: { ...works, serverUrl: other } });
    const letGo = holdChecks(1);
    // The save of Composio stays under way too, so nothing is read again before the older check answers
    const held = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: { method?: string }) => (init?.method === 'PUT' ? new Promise(() => {}) : held(url, init)));
    await open();
    await click('connect-change');
    fireEvent.change(screen.getByTestId('connect-address'), { target: { value: other } });
    await click('connect-use');
    await click('connect-composio');
    await letGo();
    expect(sent('PUT')).toEqual([['/api/admin/apps-sign-in/linear', { on: false }]]);
    expect(screen.queryByTestId('connect-error')).toBeNull();
  });

  it('drops a link waiting for “Use it anyway” when Composio is picked', async () => {
    serve({ page: view(), put: (body) => (body.acceptInsecure ? { body: {} } : { status: 409, body: { code: 'insecure' } }) });
    await open();
    fireEvent.change(screen.getByTestId('connect-address'), { target: { value: works.serverUrl } });
    await click('connect-use');
    expect(screen.getByTestId('connect-anyway')).toBeInTheDocument();
    await click('connect-composio');
    expect(screen.queryByTestId('connect-anyway')).toBeNull();
    expect(screen.queryByTestId('connect-error')).toBeNull();
    expect(sent('PUT')).toHaveLength(1);
  });

  it('does not say there is nothing to set up where a super admin has to', async () => {
    const said = () => screen.queryAllByText(connectWords.nothingToRenew).length;
    serve({ page: view({ address: works.serverUrl }) });
    await open();
    expect(said()).toBe(2);
    cleanup();
    serve({ page: view({ on: true, address: works.serverUrl, typedIn: true, readyMadeNeedsSetup: true }) });
    await open();
    expect(said()).toBe(0);
  });

  it('says setup is needed, not “Working”, after switching back to Composio where its setup is not done', async () => {
    serve({ page: view({ on: true, address: works.serverUrl, readyMadeNeedsSetup: true }) });
    await open();
    expect(await screen.findByTestId('connect-status')).toHaveTextContent(connectWords.working);
    await click('connect-composio');
    await waitFor(() => expect(screen.getByTestId('connect-composio')).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByTestId('connect-status')).toHaveTextContent(connectWords.needsSetup);
  });

  it('does not turn a saved link on when Composio is picked again while it is being checked', async () => {
    serve({ page: view({ address: works.serverUrl }) });
    let checks = 0;
    const answers = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: { method?: string }) => (init?.method === 'POST' && ++checks === 1 ? Promise.reject(new Error('offline')) : answers(url, init)));
    await open();
    await screen.findByTestId('connect-unchecked');
    const letTapGo = holdChecks(0);
    await click('connect-straight');
    await click('connect-composio');
    await letTapGo();
    expect(sent('PUT')).toEqual([]);
    expect(screen.getByTestId('connect-composio')).toHaveAttribute('aria-checked', 'true');
  });

  it('still turns the saved link on when its card is tapped twice', async () => {
    serve({ page: view({ address: works.serverUrl }) });
    let checks = 0;
    const answers = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: { method?: string }) => (init?.method === 'POST' && ++checks === 1 ? Promise.reject(new Error('offline')) : answers(url, init)));
    await open();
    await screen.findByTestId('connect-unchecked');
    const letGo = holdChecks(0);
    await click('connect-straight');
    await click('connect-straight');
    await letGo();
    expect(sent('PUT')).toHaveLength(1);
  });

  it('still saves a first link when its card is tapped while the link is checked', async () => {
    serve({ page: view() });
    await open();
    const letGo = holdChecks(0);
    fireEvent.change(screen.getByTestId('connect-address'), { target: { value: 'mcp.linear.app/mcp' } });
    await click('connect-use');
    await click('connect-straight');
    await letGo();
    expect(sent('PUT')).toHaveLength(1);
  });

  describe('for a reader whose browser is in Arabic', () => {
    let language: jest.SpyInstance;
    beforeEach(() => {
      language = jest.spyOn(window.navigator, 'language', 'get').mockReturnValue('ar-KW');
    });
    afterEach(() => language.mockRestore());

    it('is in Arabic, right to left, and checks an unanswered saved link again without saving', async () => {
      let checks = 0;
      serve({ page: view({ on: true, address: works.serverUrl }) });
      const answers = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((url: string, init?: { method?: string }) => (init?.method === 'POST' && ++checks === 1 ? Promise.reject(new Error('offline')) : answers(url, init)));
      await open();
      expect(screen.getByTestId('app-connect-page')).toHaveAttribute('dir', 'rtl');
      expect(await screen.findByTestId('connect-unchecked')).toHaveTextContent(connectWordsAr.checkFailed);
      await click('connect-recheck');
      expect(await screen.findByTestId('connect-status')).toHaveTextContent(connectWordsAr.working);
      expect(screen.getByTestId('connect-straight')).toHaveAttribute('aria-checked', 'true');
      expect(sent('PUT')).toEqual([]);
    });

    it('says a finished check’s problem and a refused save in Arabic', async () => {
      serve({ page: view({ on: true, address: works.serverUrl }), check: { status: 'none', reason: 'no_sign_in' } });
      await open();
      expect(await screen.findByTestId('connect-status')).toHaveTextContent(connectWordsAr.notWorking);
      expect(screen.getByTestId('connect-problem')).toHaveTextContent(connectWordsAr.noSignIn('Linear'));
      fetchMock.mockReset();
      serve({ put: () => ({ status: 422, body: { reason: 'own_list', message: 'Linear is already on your own list of App links.' } }) });
      cleanup();
      await open();
      fireEvent.change(screen.getByTestId('connect-address'), { target: { value: 'mcp.linear.app/mcp' } });
      await click('connect-use');
      expect(screen.getByTestId('connect-error')).toHaveTextContent(connectWordsAr.refusals.own_list('Linear'));
    });
  });

  it('shows the link found for a typed website, and uses it only on the next tap', async () => {
    serve();
    await open();
    expect(screen.getByTestId('connect-composio')).toHaveAttribute('aria-checked', 'true');
    fireEvent.change(screen.getByTestId('connect-address'), { target: { value: 'linear.app' } });
    await click('connect-use');
    expect(sent('POST')[0]).toEqual(['/api/admin/apps-sign-in/linear', { address: 'linear.app' }]);
    expect(screen.getByTestId('connect-address')).toHaveValue('https://mcp.linear.app/mcp');
    expect(screen.getByTestId('connect-found')).toHaveTextContent('We found this link. Check it is Linear’s own');
    expect(screen.getByTestId('connect-use')).toHaveTextContent('Use this link');
    expect(sent('PUT')).toEqual([]);
    await click('connect-use');
    await waitFor(() => expect(screen.getByTestId('connect-straight')).toHaveAttribute('aria-checked', 'true'));
    expect(sent('POST')).toHaveLength(2);
    expect(sent('PUT')).toEqual([['/api/admin/apps-sign-in/linear', { on: true, serverUrl: 'https://mcp.linear.app/mcp', tokenHost: 'mcp.linear.app' }]]);
  });

  it('uses a typed link at once, and first says so when its sign-in finishes at another site', async () => {
    serve();
    await open();
    fireEvent.change(screen.getByTestId('connect-address'), { target: { value: 'mcp.linear.app/mcp' } });
    await click('connect-use');
    expect(sent('PUT')).toHaveLength(1);

    fetchMock.mockReset();
    serve({ check: { ...works, tokenHost: 'codes.elsewhere.example', tokenElsewhere: true } });
    await click('connect-change');
    fireEvent.change(screen.getByTestId('connect-address'), { target: { value: 'https://mcp.linear.app/mcp' } });
    await click('connect-use');
    expect(screen.getByTestId('connect-found')).toHaveTextContent('each sign-in finishes at another: codes.elsewhere.example');
    expect(sent('PUT')).toEqual([]);
    // Another address typed: what was shown about the last one is gone
    fireEvent.change(screen.getByTestId('connect-address'), { target: { value: 'https://mcp.linear.app/other' } });
    expect(screen.queryByTestId('connect-found')).not.toBeInTheDocument();
  });

  it('switches back to Composio with one tap', async () => {
    serve({ page: view({ on: true, address: 'https://mcp.linear.app/mcp' }) });
    await open();
    await click('connect-composio');
    expect(sent('PUT')).toEqual([['/api/admin/apps-sign-in/linear', { on: false }]]);
    await waitFor(() => expect(screen.getByTestId('connect-composio')).toHaveAttribute('aria-checked', 'true'));
  });

  it.each([
    ['no_link', 'No MCP link on that website.'],
    ['no_sign_in', 'We couldn’t find a sign-in at this address.'],
    ['takes_key', 'asks for a key, not a sign-in'],
    ['not_public', 'That isn’t a public web address.'],
  ])('says why an address cannot be used (%s), and saves nothing', async (reason, said) => {
    serve({ check: { status: 'none', reason } });
    await open();
    fireEvent.change(screen.getByTestId('connect-address'), { target: { value: 'linear.app' } });
    await click('connect-use');
    expect(screen.getByTestId('connect-problem')).toHaveTextContent(said);
    expect(sent('PUT')).toEqual([]);
  });

  it('asks before using an address that is not secure', async () => {
    serve({ check: { ...works, serverUrl: 'http://mcp.linear.app/mcp' }, put: (body) => (body.acceptInsecure ? { body: {} } : { status: 409, body: { code: 'insecure' } }) });
    await open();
    fireEvent.change(screen.getByTestId('connect-address'), { target: { value: 'http://mcp.linear.app/mcp' } });
    await click('connect-use');
    expect(screen.getByTestId('connect-error')).toHaveTextContent('isn’t secure');
    await click('connect-anyway');
    expect(sent('PUT')[1]).toEqual(['/api/admin/apps-sign-in/linear', { on: true, serverUrl: 'http://mcp.linear.app/mcp', tokenHost: 'mcp.linear.app', acceptInsecure: true }]);
  });

  it('shows how to register first only for an App that wants it, with the Brick or by hand', async () => {
    serve({ page: view({ name: 'Pearl CRM', connected: 0 }), check: { ...works, status: 'register', serverUrl: 'https://mcp.pearlcrm.example/mcp', tokenHost: 'auth.pearlcrm.example', developerUrl: 'https://developers.pearlcrm.example/apps', help: 'sealed-token' } });
    await open();
    expect(screen.queryByTestId('connect-register')).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId('connect-address'), { target: { value: 'pearlcrm.example' } });
    await click('connect-use');
    expect(screen.getByText('Pearl CRM wants Universe to register first')).toBeInTheDocument();
    expect(screen.getByTestId('connect-people')).toHaveTextContent('New App, not connected yet');
    expect(screen.getByTestId('connect-start')).toHaveTextContent('Start with Scout');
    expect(screen.getByTestId('connect-start')).toHaveAttribute('href', 'https://play.example/#connectHelp=sealed-token');
    expect(screen.getByTestId('connect-open')).toHaveAttribute('href', 'https://developers.pearlcrm.example/apps');
    expect(screen.getByText('developers.pearlcrm.example')).toBeInTheDocument();
    expect(screen.getByTestId('connect-ends')).toHaveTextContent('Orbit tells you and links back here');

    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    await click('connect-copy');
    expect(writeText).toHaveBeenCalledWith('Name: Universe\nLogo: https://orbit.example/assets/icon-512x512.png\nReturn address: https://orbit.example/api/mcp/oauth/callback');

    await click('connect-paste');
    expect(screen.getByTestId('connect-save-codes')).toBeDisabled();
    expect(screen.getByTestId('connect-codes-for')).toHaveTextContent('These codes are for mcp.pearlcrm.example/mcp. Universe sends them to auth.pearlcrm.example.');
    fireEvent.change(screen.getByTestId('connect-client-id'), { target: { value: 'the-id' } });
    fireEvent.change(screen.getByTestId('connect-client-secret'), { target: { value: 'the-secret' } });
    await click('connect-save-codes');
    expect(sent('PUT')).toEqual([['/api/admin/apps-sign-in/linear', { on: true, serverUrl: 'https://mcp.pearlcrm.example/mcp', clientId: 'the-id', clientSecret: 'the-secret', tokenHost: 'auth.pearlcrm.example' }]]);
    await waitFor(() => expect(screen.queryByTestId('connect-register')).not.toBeInTheDocument());
  });

  it('saves Composio when it is kept while the App’s own sign-in is on and a new link wants registering', async () => {
    serve({
      page: view({ on: true, address: 'https://mcp.linear.app/mcp' }),
      check: { ...works, status: 'register', serverUrl: 'https://mcp.pearlcrm.example/mcp', tokenHost: 'auth.pearlcrm.example', developerUrl: null, help: 'sealed-token' },
    });
    await open();
    await click('connect-change');
    fireEvent.change(screen.getByTestId('connect-address'), { target: { value: 'https://mcp.pearlcrm.example/mcp' } });
    await click('connect-use');
    await click('connect-keep-composio');
    expect(sent('PUT')).toEqual([['/api/admin/apps-sign-in/linear', { on: false }]]);
  });

  it.each([false, true])('cannot go back to Composio while codes are being saved (own sign-in on: %s)', async (on) => {
    serve({
      page: view(on ? { on, address: works.serverUrl } : {}),
      check: { ...works, status: 'register', serverUrl: 'https://mcp.pearlcrm.example/mcp', tokenHost: 'auth.pearlcrm.example', developerUrl: null, help: 'sealed-token' },
    });
    const answers = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: { method?: string }) => (init?.method === 'PUT' ? new Promise(() => {}) : answers(url, init)));
    await open();
    if (on) await click('connect-change');
    fireEvent.change(screen.getByTestId('connect-address'), { target: { value: 'https://mcp.pearlcrm.example/mcp' } });
    await click('connect-use');
    await click('connect-paste');
    fireEvent.change(screen.getByTestId('connect-client-id'), { target: { value: 'the-id' } });
    await click('connect-save-codes');
    expect(screen.getByTestId('connect-keep-composio')).toBeDisabled();
    await click('connect-keep-composio');
    expect(sent('PUT')).toHaveLength(1);
    expect(screen.getByTestId('connect-register')).toBeInTheDocument();
  });

  it('opens the steps when saving finds the App registers nobody, though its check said it would', async () => {
    serve({ put: () => ({ status: 422, body: { code: 'register', developerUrl: null, help: 'from-the-save', message: 'Linear wants Universe to register first.' } }) });
    await open();
    fireEvent.change(screen.getByTestId('connect-address'), { target: { value: 'https://mcp.linear.app/mcp' } });
    await click('connect-use');
    expect(screen.getByTestId('connect-register')).toBeInTheDocument();
    expect(screen.getByTestId('connect-start')).toHaveAttribute('href', 'https://play.example/#connectHelp=from-the-save');
    await click('connect-paste');
    fireEvent.change(screen.getByTestId('connect-client-id'), { target: { value: 'the-id' } });
    expect(screen.getByTestId('connect-save-codes')).toBeEnabled();
  });

  it('offers to use an address that is not secure from the register steps too', async () => {
    serve({
      check: { ...works, status: 'register', serverUrl: 'http://mcp.pearlcrm.example/mcp', tokenHost: 'auth.pearlcrm.example', developerUrl: null, help: 'sealed-token' },
      put: (body) => (body.acceptInsecure ? { body: {} } : { status: 409, body: { code: 'insecure' } }),
    });
    await open();
    fireEvent.change(screen.getByTestId('connect-address'), { target: { value: 'http://mcp.pearlcrm.example/mcp' } });
    await click('connect-use');
    await click('connect-paste');
    fireEvent.change(screen.getByTestId('connect-client-id'), { target: { value: 'the-id' } });
    await click('connect-save-codes');
    expect(screen.getByTestId('connect-error')).toHaveTextContent('isn’t secure');
    await click('connect-anyway');
    expect(sent('PUT')[1][1]).toEqual({ on: true, serverUrl: 'http://mcp.pearlcrm.example/mcp', clientId: 'the-id', tokenHost: 'auth.pearlcrm.example', acceptInsecure: true });
  });

  it('picks with the arrow keys, keeps one stop for Tab, and holds the address still while it is checked', async () => {
    serve({ page: view({ on: true, address: 'https://mcp.linear.app/mcp' }) });
    await open();
    expect(screen.getByTestId('connect-straight')).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('connect-composio')).toHaveAttribute('tabindex', '-1');
    await act(async () => {
      fireEvent.keyDown(screen.getByTestId('connect-straight'), { key: 'ArrowRight' });
    });
    expect(sent('PUT')).toEqual([['/api/admin/apps-sign-in/linear', { on: false }]]);

    fetchMock.mockImplementation(() => new Promise(() => undefined));
    await click('connect-change');
    fireEvent.change(screen.getByTestId('connect-address'), { target: { value: 'linear.app' } });
    await click('connect-use');
    expect(screen.getByTestId('connect-address')).toHaveAttribute('readonly');
  });

  it('opens at the steps for new codes when the App stopped accepting the ones it had', async () => {
    serve({ page: view({ on: true, address: 'https://mcp.linear.app/mcp', codesEnded: { developerUrl: null, help: 'sealed-token' } }) });
    await open();
    expect(screen.getByText('Linear stopped accepting Universe’s codes')).toBeInTheDocument();
    expect(screen.getByTestId('connect-people')).toHaveTextContent('38 people use it');
    await click('connect-keep-composio');
    expect(sent('PUT')).toEqual([['/api/admin/apps-sign-in/linear', { on: false }]]);
  });

  it('holds the new codes until the link is checked, and says when sign-ins finish at another site', async () => {
    let answer: unknown = { status: 'none', reason: 'no_sign_in' };
    serve({ page: view({ on: true, address: 'https://mcp.linear.app/mcp', codesEnded: { developerUrl: null, help: 'sealed-token' } }) });
    const served = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: { method?: string }) =>
      init?.method === 'POST' ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(answer) }) : served(url, init));
    await open();
    await click('connect-paste');
    fireEvent.change(screen.getByTestId('connect-client-id'), { target: { value: 'the-id' } });
    expect(screen.getByTestId('connect-save-codes')).toBeDisabled();
    expect(screen.getByTestId('connect-codes-problem')).toHaveTextContent('We couldn’t find a sign-in at this address.');

    answer = { ...works, tokenHost: 'codes.elsewhere.example', tokenElsewhere: true };
    await click('connect-check-again');
    expect(screen.queryByTestId('connect-codes-problem')).not.toBeInTheDocument();
    expect(screen.getByTestId('connect-codes-elsewhere')).toHaveTextContent('codes.elsewhere.example');
    expect(screen.getByTestId('connect-save-codes')).toBeEnabled();
  });

  it('says so for an App people do not connect their own account to, and sends anyone else home', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, json: () => Promise.resolve({}) });
    render(<AppConnectPage params={{ key: 'linear' } as unknown as Promise<{ key: string }>} />);
    expect(await screen.findByTestId('connect-missing')).toBeInTheDocument();
  });
});
